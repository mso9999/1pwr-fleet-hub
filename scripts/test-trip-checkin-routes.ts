#!/usr/bin/env tsx
/**
 * Route-level trip check-in + PATCH guard tests against the real db.ts schema (temp DB).
 * Token verification is replaced: "Authorization: Bearer <key>" picks a user from USERS.
 * Run: npm run test:trip-checkin-routes
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fh-checkin-"));
process.env.DB_PATH = path.join(tmp, "fleet-hub.db");

type U = { id: string; email: string; role: string; name: string; department: string; organizationId: string };
const mk = (id: string, role: string, email: string): U => ({
  id, email, role, name: id, department: "", organizationId: "1pwr_lesotho",
});
const USERS: Record<string, U> = {
  driver: mk("u-driver", "driver", "driver@1pwrafrica.com"),
  other: mk("u-other", "driver", "other@1pwrafrica.com"),
  fleet: mk("u-fleet", "fleet_lead", "fleet@1pwrafrica.com"),
};

const req = require as NodeRequire;
const authPath = req.resolve("../src/lib/server-auth");
req.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    getVerifiedFleetUser: async (r: Request) => {
      const h = r.headers.get("authorization") || "";
      return h.startsWith("Bearer ") ? USERS[h.slice(7)] ?? null : null;
    },
    // Routes guarded by requireFleetUser (src/lib/api-guard.ts) call verifyFleetUser.
    verifyFleetUser: async (r: Request) => {
      const h = r.headers.get("authorization") || "";
      if (!h.startsWith("Bearer ")) return { user: null, reason: "no_bearer" };
      const user = USERS[h.slice(7)] ?? null;
      return user ? { user, reason: "ok" } : { user: null, reason: "bad_token" };
    },
  },
} as unknown as NodeJS.Module;

const { NextRequest } = req("next/server") as typeof import("next/server");
const { getDb } = req("../src/lib/db") as typeof import("../src/lib/db");
const checkinRoute = req("../src/app/api/trips/[id]/checkin/route") as typeof import("../src/app/api/trips/[id]/checkin/route");
const tripRoute = req("../src/app/api/trips/[id]/route") as typeof import("../src/app/api/trips/[id]/route");
const lib = req("../src/lib/trip-checkin") as typeof import("../src/lib/trip-checkin");
const dep = req("../src/lib/eligible-for-departure") as typeof import("../src/lib/eligible-for-departure");

const db = getDb();

function call(
  handler: (r: import("next/server").NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>,
  id: string,
  who: string | null,
  body: Record<string, unknown>
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (who) headers.authorization = `Bearer ${who}`;
  const r = new NextRequest(`http://localhost/api/trips/${id}`, { method: "PATCH", headers, body: JSON.stringify(body) });
  return handler(r, { params: Promise.resolve({ id }) });
}
const checkin = (id: string, who: string | null, body: Record<string, unknown> = { odoEnd: 1200, arrivalLocation: "HQ" }) =>
  call(checkinRoute.PATCH, id, who, body);
const patch = (id: string, who: string | null, body: Record<string, unknown>) => call(tripRoute.PATCH, id, who, body);
const trip = (id: string) => db.prepare("SELECT * FROM trips WHERE id = ?").get(id) as Record<string, unknown>;

// fixtures
for (const u of Object.values(USERS)) {
  db.prepare("INSERT INTO users (id, email, name, role, organization_id, is_active) VALUES (?, ?, ?, ?, '1pwr_lesotho', 1)").run(u.id, u.email, u.name, u.role);
}
db.prepare("INSERT INTO ehs_approved_drivers (id, email, display_name) VALUES ('ehs1', ' Driver@1pwrafrica.com ', 'Driver')").run();
db.prepare("INSERT INTO vehicles (id, code, status, total_mileage_km) VALUES ('v1', 'V1', 'deployed', 1000)").run();
db.prepare("INSERT INTO missions (id, organization_id) VALUES ('m1', '1pwr_lesotho')").run();
let n = 0;
function addTrip(over: Record<string, string | number | null> = {}): string {
  const id = `t${++n}`;
  const row = {
    id, vehicle_id: "v1", driver_id: "ehs1", driver_name: "Driver", odo_start: 1000, departure_location: "HQ",
    destination: "Site", mission_id: "m1", departed_at: "2026-12-01T06:00:00.000Z", ...over,
  };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO trips (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...Object.values(row));
  return id;
}

async function main(): Promise<void> {
  // 401 / 404 / 403
  const t1 = addTrip();
  assert.equal((await checkin(t1, null)).status, 401, "no token");
  assert.equal((await checkin("nope", "fleet")).status, 404);
  const r403 = await checkin(t1, "other");
  assert.equal(r403.status, 403, "non-driver");
  assert.equal(trip(t1).checkin_at, null);

  // B1: non-driver cannot become the driver via PATCH driverId (by users.id or otherwise)
  for (const driverId of [USERS.other.id, "ehs-other"]) {
    const r = await patch(t1, "other", { driverId });
    assert.equal(r.status, 403, `PATCH driverId=${driverId} rejected`);
    assert.equal(((await r.json()) as { reason: string }).reason, "management_only_fields");
  }
  assert.equal(trip(t1).driver_id, "ehs1");
  // and the old users.id shortcut is gone even if driver_id was set directly
  const tShortcut = addTrip({ driver_id: USERS.other.id });
  assert.equal((await checkin(tShortcut, "other")).status, 403, "driver_id === user.id no longer grants check-in");

  // PATCH guard: non-management rejected for each management-only field, other edits still work
  for (const body of [
    { odoStart: 5 }, { odoEnd: 5000 }, { distance: 1 }, { arrivalLocation: "X" }, { issuesObserved: "x" },
    { loadIn: "x" }, { checkoutAt: "2020-01-01T00:00:00.000Z" }, { source: "api" }, { driverId: "x" },
  ]) {
    assert.equal((await patch(t1, "other", body)).status, 403, `PATCH ${Object.keys(body)[0]} rejected`);
  }
  assert.equal((await patch(t1, "other", { destination: "Elsewhere", passengers: "2" })).status, 200, "other edits work");
  assert.equal(trip(t1).destination, "Elsewhere");
  // unchanged values resent by the edit form are fine
  assert.equal((await patch(t1, "other", { driverId: "ehs1", odoStart: 1000, odoEnd: null, issuesObserved: "", destination: "Site" })).status, 200);
  assert.equal((await patch(t1, "other", { checkinAt: "2026-12-02T00:00:00.000Z" })).status, 400, "checkinAt still blocked");
  assert.equal((await patch(t1, null, { destination: "Y" })).status, 401);
  // management may change them; audit snapshot carries driver_id
  assert.equal((await patch(t1, "fleet", { driverId: "ehs1", odoStart: 1001 })).status, 200);
  assert.equal(trip(t1).odo_start, 1001);
  const audit = db.prepare("SELECT before_json FROM record_mutation_log WHERE entity_id = ? AND action = 'update' ORDER BY rowid DESC LIMIT 1").get(t1) as { before_json: string };
  assert.ok("driver_id" in JSON.parse(audit.before_json), "audit subset includes driver_id");
  assert.equal((await patch(t1, "fleet", { odoStart: 1000 })).status, 200);

  // driver (EHS email, with stray whitespace/case) checks in, with issues -> numbered work order + history
  const rOk = await checkin(t1, "driver", { odoEnd: 1200, arrivalLocation: "HQ", issuesObserved: "Brake squeal" });
  assert.equal(rOk.status, 200);
  const done = trip(t1);
  assert.equal(done.distance, 200);
  const wo = db.prepare("SELECT * FROM work_orders WHERE vehicle_id = 'v1'").get() as Record<string, string>;
  assert.match(wo.work_order_number, /^WO-LS-\d{4}-\d{5}$/);
  assert.equal(wo.symptom, "Brake squeal");
  const hist = db.prepare("SELECT * FROM work_order_status_history WHERE work_order_id = ?").all(wo.id) as Array<Record<string, string>>;
  assert.equal(hist.length, 1);
  assert.equal(hist[0].to_status, "reported");
  assert.equal(hist[0].changed_by_id, "u-driver");

  // already checked in: 409, no duplicate work order; non-management cannot edit it afterwards
  const again = await checkin(t1, "fleet", { odoEnd: 1300, arrivalLocation: "HQ", issuesObserved: "again" });
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { reason: string }).reason, "already_checked_in");
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM work_orders").get() as { c: number }).c, 1);
  assert.equal((await patch(t1, "other", { odoEnd: 1 })).status, 403);
  assert.equal((await patch(t1, "fleet", { issuesObserved: "fixed typo" })).status, 200, "management may edit after check-in");

  // stale-snapshot double apply is stopped in SQL, nothing leaks
  const t2 = addTrip();
  const stale = trip(t2);
  assert.equal((await checkin(t2, "fleet")).status, 200);
  const woBefore = (db.prepare("SELECT COUNT(*) AS c FROM work_orders").get() as { c: number }).c;
  assert.throws(
    () =>
      lib.applyCheckin(db, {
        tripId: t2, trip: stale, actorName: "x", now: "2026-12-03T00:00:00.000Z",
        input: { odoEnd: 1500, arrivalLocation: "Z", issues: "dup", loadIn: "" },
      }),
    lib.CheckinConflictError
  );
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM work_orders").get() as { c: number }).c, woBefore);
  assert.notEqual(trip(t2).arrival_location, "Z");

  // not departed: 409 for everyone when the trip has a mission
  const t3 = addTrip({ departed_at: null });
  assert.equal(((await (await checkin(t3, "fleet")).json()) as { reason: string }).reason, "not_departed");
  assert.equal((await checkin(t3, "driver")).status, 409);

  // B2 legacy: no departed_at and no mission -> fleet management only
  const t4 = addTrip({ departed_at: null, mission_id: null });
  assert.equal((await checkin(t4, "driver")).status, 409, "driver cannot check in legacy trip");
  assert.equal((await checkin(t4, "other")).status, 403);
  assert.equal(trip(t4).checkin_at, null);
  assert.equal((await checkin(t4, "fleet")).status, 200, "fleet management can");
  const legacyAudit = db.prepare("SELECT after_json FROM record_mutation_log WHERE entity_id = ? AND action = 'checkin'").get(t4) as { after_json: string };
  assert.equal(JSON.parse(legacyAudit.after_json).legacy_no_departure_checkin, true);
  const normalAudit = db.prepare("SELECT after_json FROM record_mutation_log WHERE entity_id = ? AND action = 'checkin'").get(t2) as { after_json: string };
  assert.equal("legacy_no_departure_checkin" in JSON.parse(normalAudit.after_json), false);

  // expected-return end of day in organisation timezone
  assert.equal(dep.endOfOrganizationDayIso(db, "1pwr_lesotho", "2026-12-20"), "2026-12-20T21:59:59.000Z");
  const bn = db.prepare("SELECT id, timezone_offset FROM organizations WHERE timezone_offset = 1 LIMIT 1").get() as { id: string } | undefined;
  if (bn) {
    assert.equal(dep.endOfOrganizationDayIso(db, bn.id, "2026-12-20"), "2026-12-20T22:59:59.000Z");
    assert.equal(dep.organizationDateOf(db, bn.id, "2026-12-20T22:59:59.000Z"), "2026-12-20");
  }
  assert.equal(dep.organizationDateOf(db, "1pwr_lesotho", "2026-12-20T21:59:59.000Z"), "2026-12-20");

  console.log("trip check-in routes OK");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
