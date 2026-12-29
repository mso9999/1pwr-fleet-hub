/** Run: npm run test:mission-decision-rules */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mission-rules-")), "t.db");
process.env.FLEET_INTEGRATION_API_KEY = "test-integration-key";

async function main(): Promise<void> {
  const { hrUpdateConflicts, missionDecisionBlock, missionStepBlock } = await import("../src/lib/mission-decision-rules");
  for (const life of ["withdrawn", "cancelled", "capacity_cancelled", "expired_no_trip", "archived_unclosed"]) {
    assert.ok(missionDecisionBlock({ approval_status: "pending", lifecycle_status: life }), life);
  }
  assert.ok(missionDecisionBlock({ approval_status: "cancelled" }));
  assert.ok(missionDecisionBlock({ approval_status: "draft" }));
  for (const approval of ["pending", "revision_requested", "approved", "rejected"]) {
    for (const life of [null, "active", "deferred", "checkout_hold"]) {
      assert.equal(missionDecisionBlock({ approval_status: approval, lifecycle_status: life }), null);
    }
  }
  const at = (iso: string) => Date.parse(iso);
  const fleet = { approval_status: "approved", approved_at: "2026-12-10T10:00:00Z", approved_by_id: "u1", hr_source_updated_at: null };
  assert.equal(hrUpdateConflicts(fleet, "rejected", at("2026-12-11T10:00:00Z")), true, "later HR decision must not replace Fleet's");
  assert.equal(hrUpdateConflicts(fleet, "pending", at("2026-12-09T10:00:00Z")), true, "a plain HR sync never reopens");
  assert.equal(hrUpdateConflicts(fleet, "rejected", at("2026-12-09T10:00:00Z")), false, "an earlier HR decision still wins");
  assert.equal(hrUpdateConflicts({ ...fleet, approved_at: null }, "rejected", at("2026-12-09T10:00:00Z")), true, "unknown time keeps the decision");
  assert.equal(hrUpdateConflicts({ approval_status: "pending" }, "approved", 0), false);

  // Every step from every lifecycle, for an approved mission.
  const lives = ["active", "deferred", "checkout_hold", "capacity_cancelled", "expired_no_trip", "withdrawn", "cancelled", "archived_unclosed"];
  const allowed: Record<string, string[]> = {
    hold: ["active", "deferred"],
    defer: ["active", "checkout_hold"],
    cancel_capacity: ["active", "deferred", "checkout_hold"],
    reactivate: ["deferred", "checkout_hold", "capacity_cancelled", "expired_no_trip"],
    resubmit: ["active", "deferred", "checkout_hold"],
    withdraw: ["active", "deferred", "checkout_hold"],
    edit: ["active", "deferred", "checkout_hold"],
  };
  for (const [step, from] of Object.entries(allowed)) {
    for (const life of lives) {
      const block = missionStepBlock({ approval_status: "approved", lifecycle_status: life }, step as never);
      assert.equal(block === null, from.includes(life), `${step} from ${life}`);
      assert.ok(missionStepBlock({ approval_status: "cancelled", lifecycle_status: life }, step as never), `${step} on a cancelled mission`);
    }
  }
  for (const step of ["hold", "defer", "cancel_capacity"] as const) {
    assert.ok(missionStepBlock({ approval_status: "rejected" }, step));
    assert.equal(missionStepBlock({ approval_status: "pending", lifecycle_status: null }, step), null);
  }

  // Through the real HR route.
  const { getDb, ensureMissionsTableAndVehicleRequestMissionId } = await import("../src/lib/db");
  const { NextRequest } = await import("next/server");
  const { PATCH } = await import("../src/app/api/integrations/v1/missions/[id]/route");
  const db = getDb();
  ensureMissionsTableAndVehicleRequestMissionId(db);
  const cols = (db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string; notnull: number; dflt_value: unknown; pk: number }>);
  const add = (id: string, set: Record<string, unknown>) => {
    const row: Record<string, unknown> = { id, organization_id: "1pwr_lesotho", ...set };
    for (const c of cols) if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = "";
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO missions (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]));
  };
  const get = (id: string) => db.prepare("SELECT approval_status a, lifecycle_status l, approved_by_id b FROM missions WHERE id = ?").get(id) as { a: string; l: string; b: string };
  const send = async (id: string, body: object) =>
    (await PATCH(
      new NextRequest(`http://localhost/api/integrations/v1/missions/${id}`, {
        method: "PATCH", body: JSON.stringify(body), headers: { "x-fleet-integration-key": "test-integration-key" },
      }),
      { params: Promise.resolve({ id }) }
    )).status;

  add("mdr-fleet", { approval_status: "approved", approved_at: "2026-12-10T10:00:00Z", approved_by_id: "u1" });
  assert.equal(await send("mdr-fleet", { action: "reject", sourceUpdatedAt: "2026-12-11T10:00:00Z" }), 409);
  assert.equal(await send("mdr-fleet", { hrRequestStatus: "submitted", sourceUpdatedAt: "2026-12-11T10:00:00Z" }), 409);
  assert.equal(await send("mdr-fleet", { action: "approve", sourceUpdatedAt: "2026-12-11T10:00:00Z" }), 200);
  assert.deepEqual(get("mdr-fleet"), { a: "approved", l: "active", b: "u1" });

  add("mdr-gone", { approval_status: "cancelled", lifecycle_status: "withdrawn" });
  assert.equal(await send("mdr-gone", { action: "approve", sourceUpdatedAt: "2026-12-11T10:00:00Z" }), 409);
  assert.deepEqual([get("mdr-gone").a, get("mdr-gone").l], ["cancelled", "withdrawn"]);

  add("mdr-open", { approval_status: "pending" });
  assert.equal(await send("mdr-open", { action: "approve", sourceUpdatedAt: "2026-12-11T10:00:00Z" }), 200);
  assert.equal(get("mdr-open").a, "approved");
  assert.equal(await send("mdr-open", { action: "reject", sourceUpdatedAt: "2026-12-12T10:00:00Z" }), 409);

  // The Fleet approve action uses the same rule and no longer forces the lifecycle back to active.
  const route = fs.readFileSync(path.join(__dirname, "../src/app/api/missions/[id]/route.ts"), "utf8");
  const decide = route.slice(route.indexOf('action === "approve" || action === "reject"'), route.indexOf('if (action === "submit")'));
  assert.match(decide, /missionDecisionBlock\(current\)/);
  assert.doesNotMatch(decide, /lifecycle_status = 'active'/);
  console.log("mission decision rules tests passed");
}

main().catch((error) => { console.error(error); process.exit(1); });
