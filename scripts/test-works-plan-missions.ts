/**
 * Draft missions from an issued Nexus works plan: key, switch, validation, draft status,
 * idempotent retry, lookup by ref. Throwaway SQLite file (DB_PATH set before the DB loads).
 * Run: npx tsx scripts/test-works-plan-missions.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-works-plan-"));
process.env.DB_PATH = path.join(dir, "fleet-hub.db");
process.env.FLEET_INTEGRATION_API_KEY = "test-integration-key-123";

type Handler = (req: unknown) => Response | Promise<Response>;

async function main() {
  const { getDb } = await import("../src/lib/db");
  const { NextRequest } = await import("next/server");
  const mod = (await import("../src/app/api/integrations/v1/works-plan-missions/route")) as unknown as Record<string, Handler>;
  const db = getDb();
  const KEY = { "x-fleet-integration-key": "test-integration-key-123" };
  const req = (method: string, body?: unknown, headers: Record<string, string> = KEY, query = "") =>
    new NextRequest(new Request(`http://localhost/api/integrations/v1/works-plan-missions${query}`, {
      method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  const good = {
    sourceRef: "wp:abc123:v3:DON-1", organizationId: "1pwr_benin",
    title: "Planning janvier · DON-1 Implantation des poteaux", destination: "DON",
    departureDate: "2027-01-25", returnDate: "2027-02-06",
    personnelManifest: [{ employee_id: "BJ001", name: "Chef Un", department: "Ingénierie" },
                        { employee_id: "BJ002", name: "Monteur" }],
    plannedVehicleLabel: "BJ-HLX-01 Toyota Hilux", plannedDriverName: "Chauffeur Un",
  };
  const count = () => (db.prepare("SELECT COUNT(*) AS c FROM missions").get() as { c: number }).c;

  assert.equal((await mod.POST(req("POST", good, {}))).status, 401, "no key → 401");
  delete process.env.FLEET_WORKS_PLAN_MISSIONS;
  assert.equal((await mod.POST(req("POST", good))).status, 503, "switched off → 503");
  assert.equal(count(), 0);
  process.env.FLEET_WORKS_PLAN_MISSIONS = "1";
  assert.equal((await mod.POST(req("POST", { ...good, sourceRef: "DON-1" }))).status, 422);
  assert.equal((await mod.POST(req("POST", { ...good, returnDate: "2027-01-01" }))).status, 422);
  assert.equal((await mod.POST(req("POST", { ...good, organizationId: "" }))).status, 422);
  assert.equal(count(), 0, "invalid bodies write nothing");

  const first = await mod.POST(req("POST", good));
  assert.equal(first.status, 201);
  const created = (await first.json()) as Record<string, unknown>;
  assert.equal(created.created, true);
  const row = db.prepare("SELECT * FROM missions WHERE id = ?").get(created.id) as Record<string, unknown>;
  assert.equal(row.approval_status, "draft", "works plan missions start as drafts");
  assert.equal(row.mission_type, "works_plan");
  assert.equal(row.source_system, "works_plan");
  assert.equal(row.source_ref, "wp:abc123:v3:DON-1");
  assert.equal(row.crew_size, 2);
  assert.equal(row.assigned_vehicle_id, null, "nothing reserved");
  assert.match(String(row.notes), /BJ-HLX-01/);

  const again = await mod.POST(req("POST", good));
  assert.equal(again.status, 200);
  assert.equal(((await again.json()) as Record<string, unknown>).created, false);
  assert.equal(count(), 1, "a retry returns the same mission");

  const byRef = (await (await mod.GET(req("GET", undefined, KEY, "?sourceRef=wp:abc123:v3:DON-1"))).json()) as unknown[];
  assert.equal(byRef.length, 1);
  const byPrefix = (await (await mod.GET(req("GET", undefined, KEY, "?sourcePrefix=wp:abc123:v3:"))).json()) as unknown[];
  assert.equal(byPrefix.length, 1);
  assert.equal((await mod.GET(req("GET", undefined, {}, "?sourceRef=x"))).status, 401);
  console.log("works plan missions: all checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
