import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

async function main() {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".recovery-test-"));
  process.env.DB_PATH = path.join(dir, "triage.db");
  process.env.FLEET_SITREP_REVIEW_KEY = "local-test-only-key-not-a-real-secret";
  try {
    const [{ getDb }, { loadRecovery }, { GET, POST }, { NextRequest }] = await Promise.all([
      import("../src/lib/db"), import("../src/lib/recovery-triage"), import("../src/app/api/triage/recovery/route"), import("next/server"),
    ]);
    const db = getDb();
    try {
      const ls = "1pwr_lesotho", bj = "1pwr_benin", zm = "1pwr_zambia";
      const vehicle = (id: string, country = ls, secondment: string | null = null, status = "grounded") =>
        db.prepare(`INSERT INTO vehicles (id,organization_id,code,make,model,seconded_to_org,status)
          VALUES (?, ?, ?, 'test', 'test', ?, ?)`).run(id, country, id, secondment, status);
      const wo = (id: string, vin: string, country = ls, status = "queued") => db.prepare(`INSERT INTO work_orders
        (id,vehicle_id,organization_id,title,status) VALUES (?,?,?, ?, ?)`).run(id, vin, country, id, status);
      const po = (id: string, woid: string, amount: number, cur = "LSL", status = "pending", pr = id) => db.prepare(`INSERT INTO
        work_order_po_links (id,work_order_id,pr_number,amount,currency,status) VALUES (?,?,?,?,?,?)`).run(id, woid, pr, amount, cur, status);
      vehicle("small"); wo("small-wo", "small"); po("small-p", "small-wo", 90);
      vehicle("twowos"); wo("first-wo", "twowos"); wo("second-wo", "twowos");
      po("first-link", "first-wo", 100, "LSL", "pending", "real-pr");
      po("duplicate-link", "second-wo", 100, "LSL", "pending", "real-pr");
      db.prepare(`INSERT INTO pr_cost_cache (id,work_order_id,vehicle_id,pr_number,approved_amount,currency,pr_status)
                  VALUES ('cache','first-wo','twowos','real-pr',110,'LSL','approved')`).run();
      vehicle("unknown"); wo("unknown-wo", "unknown"); po("void-link", "unknown-wo", 5, "LSL", "cancelled");
      vehicle("foreign"); wo("foreign-wo", "foreign"); po("foreign-quote", "foreign-wo", 10, "USD");
      vehicle("working", ls, null, "operational"); wo("routine", "working"); po("routine-pr", "routine", 1);
      vehicle("down-no-wo"); wo("closed-wo", "down-no-wo", ls, "closed");
      vehicle("borrowed", ls, zm); wo("borrowed-wo", "borrowed", ls); po("borrowed-pr", "borrowed-wo", 100);
      vehicle("bn"); db.prepare("UPDATE vehicles SET organization_id=? WHERE id='bn'").run(bj);
      wo("bn-wo", "bn", bj); po("bn-pr", "bn-wo", 20000, "XOF");
      const q = loadRecovery(db, ls)!;
      assert.deepEqual(q.rows.filter((row) => row.estimate !== null).map((row) => [row.id,row.estimate]), [["small",90],["twowos",110]]);
      assert.equal(q.rows.find((row) => row.id === "foreign")?.estimate, null);
      assert.equal(q.rows.find((row) => row.id === "unknown")?.knownCost, null);
      assert(!q.rows.some((row) => ["borrowed","bn","working"].includes(row.id)));
      assert.equal(loadRecovery(db, zm)?.rows[0]?.id, "borrowed");
      assert.equal(loadRecovery(db, zm)?.rows[0]?.estimate, null);
      assert.equal(loadRecovery(db, bj)?.rows[0]?.estimate, 20000);
      const url = `http://localhost/api/triage/recovery?org=${ls}`;
      const headers = { "x-fleet-sitrep-key": process.env.FLEET_SITREP_REVIEW_KEY!, "content-type": "application/json" };
      const body = { organizationId: ls, basis: q.basis, sitrepReference: "SITREP_20261218", adjustments: [
        { vehicleId: "foreign", reason: "WO foreign-wo: verify USD conversion; rescue priority." },
      ] };
      assert.equal((await GET(new NextRequest(url))).status, 401);
      assert.equal((await POST(new NextRequest(url, { method: "POST", body: JSON.stringify(body) }))).status, 401);
      const publish = (value: object) => POST(new NextRequest(url, { method: "POST", headers, body: JSON.stringify(value) }));
      assert.equal((await publish({ ...body, basis: "stale" })).status, 409);
      assert.equal((await publish({ ...body, adjustments: [{ vehicleId: "bn", reason: "A foreign organization must never be ranked here." }] })).status, 400);
      assert.equal((await publish(body)).status, 201);
      assert.equal((await publish(body)).status, 200);
      assert.equal((await publish({ ...body, adjustments: [] })).status, 409);
      let view = await (await GET(new NextRequest(url, { headers }))).json();
      assert(view.review.current);
      assert.equal(view.review.adjustments[0].vehicleId, "foreign");
      assert.equal(view.rows[0].id, "small");
      db.prepare("UPDATE work_order_po_links SET amount=91 WHERE id='small-p'").run();
      view = await (await GET(new NextRequest(url, { headers }))).json();
      assert.equal(view.review.current, false);
      assert.deepEqual(view.review.adjustments, []);
      assert.equal((await publish(body)).status, 409);
      console.log("Recovery triage: country, secondment, evidence, deduplication, review, replay and freshness checks passed");
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
