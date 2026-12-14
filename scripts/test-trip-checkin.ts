#!/usr/bin/env tsx
/**
 * Trip check-in: authorisation, validation, vehicle status, issues work order.
 * Run: npm run test:trip-checkin
 */
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  applyCheckin,
  canCheckInTrip,
  validateCheckin,
  type CheckinUser,
} from "../src/lib/trip-checkin";

const db = new Database(":memory:");
db.exec(`
  CREATE TABLE vehicles (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'operational', current_location TEXT DEFAULT '', total_mileage_km INTEGER DEFAULT 0, updated_at TEXT);
  CREATE TABLE trips (id TEXT PRIMARY KEY, organization_id TEXT, vehicle_id TEXT, driver_id TEXT, driver_name TEXT, mission_id TEXT,
    odo_start REAL, odo_end REAL, arrival_location TEXT, checkin_at TEXT, departed_at TEXT, issues_observed TEXT, load_in TEXT, distance REAL);
  CREATE TABLE missions (id TEXT PRIMARY KEY, trip_id TEXT, updated_at TEXT);
  CREATE TABLE status_log (id INTEGER PRIMARY KEY, entity_type TEXT, entity_id TEXT, old_status TEXT, new_status TEXT, changed_by TEXT, changed_at TEXT);
  CREATE TABLE ehs_approved_drivers (id TEXT PRIMARY KEY, email TEXT NOT NULL);
  CREATE TABLE work_orders (id TEXT PRIMARY KEY, organization_id TEXT, vehicle_id TEXT, title TEXT, description TEXT, type TEXT, priority TEXT, status TEXT, reported_by TEXT, downtime_start TEXT, created_at TEXT, updated_at TEXT, work_order_number TEXT, symptom TEXT);
  CREATE TABLE work_order_seq (organization_id TEXT, year INTEGER, seq INTEGER);
  CREATE TABLE organizations (id TEXT PRIMARY KEY, code TEXT);
  CREATE TABLE work_order_status_history (id INTEGER PRIMARY KEY, work_order_id TEXT, from_status TEXT, to_status TEXT, changed_by_id TEXT, changed_by_name TEXT, reason TEXT, changed_at TEXT);
  INSERT INTO organizations (id, code) VALUES ('1pwr_lesotho', '1PWR-LS');
  INSERT INTO ehs_approved_drivers (id, email) VALUES ('ehs1', 'Driver@1pwrafrica.com');
  INSERT INTO vehicles (id, status, total_mileage_km) VALUES ('v1', 'deployed', 1000), ('v2', 'in-maintenance', 1000);
  INSERT INTO missions (id, trip_id) VALUES ('m1', 't1');
`);

const trip = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "t1", organization_id: "1pwr_lesotho", vehicle_id: "v1", driver_id: "ehs1", driver_name: "Driver",
  mission_id: "m1", odo_start: 1000, departed_at: "2026-12-01T06:00:00.000Z", checkin_at: null, ...over,
});
const user = (over: Partial<CheckinUser> = {}): CheckinUser => ({ id: "u1", email: "x@1pwrafrica.com", role: "user", name: "X", ...over });

// authorisation
assert.equal(canCheckInTrip(db, trip(), user({ email: "driver@1PWRAFRICA.com" })), true, "driver by email, case-insensitive");
assert.equal(canCheckInTrip(db, trip({ driver_id: "u1" }), user()), false, "driver_id equal to users.id is not a driver match");
db.prepare("INSERT INTO ehs_approved_drivers (id, email) VALUES ('ehs2', '  Padded@1pwrafrica.com ')").run();
assert.equal(canCheckInTrip(db, trip({ driver_id: "ehs2" }), user({ email: "padded@1pwrafrica.com" })), true, "EHS email whitespace/case tolerated");
assert.equal(canCheckInTrip(db, trip(), user()), false, "other user denied");
assert.equal(canCheckInTrip(db, trip(), user({ role: "fleet_lead" })), true);
assert.equal(canCheckInTrip(db, trip(), user({ role: "manager" })), true);
assert.equal(canCheckInTrip(db, trip(), user({ role: "admin" })), true);
assert.equal(canCheckInTrip(db, trip(), user({ role: "superadmin" })), true);
assert.equal(canCheckInTrip(db, trip({ driver_id: "" }), user({ email: "" })), false);

// validation
const good = { odoEnd: 1200, arrivalLocation: "HQ" };
const bad = (t: Record<string, unknown>, b: Record<string, unknown>, o: { isManagement?: boolean } = {}) => {
  const r = validateCheckin(t, b, o);
  assert.equal(r.ok, false);
  return r.ok ? null : r;
};
assert.equal(bad(trip({ departed_at: null }), good)?.status, 409);
assert.equal(bad(trip({ departed_at: null }), good)?.reason, "not_departed");
assert.equal(bad(trip({ departed_at: null, mission_id: null }), good)?.reason, "not_departed", "legacy trip: driver still blocked");
assert.equal(bad(trip({ departed_at: null }), good, { isManagement: true })?.reason, "not_departed", "mission trip: management blocked too");
const legacy = validateCheckin(trip({ departed_at: null, mission_id: null }), good, { isManagement: true });
assert.ok(legacy.ok && legacy.legacyNoDeparture, "legacy trip: management allowed");
assert.equal(bad(trip({ checkin_at: "2026-12-02" }), good)?.reason, "already_checked_in");
assert.equal(bad(trip(), { arrivalLocation: "HQ" })?.status, 400);
assert.equal(bad(trip(), { ...good, odoEnd: "abc" })?.status, 400);
assert.equal(bad(trip(), { ...good, odoEnd: "" })?.status, 400);
assert.equal(bad(trip(), { odoEnd: 1200, arrivalLocation: "  " })?.status, 400);
assert.equal(bad(trip(), { ...good, odoEnd: 999 })?.reason, "odo_end_below_start");
const ok = validateCheckin(trip(), { ...good, odoEnd: "1000" });
assert.equal(ok.ok, true, "odoEnd == odo_start is allowed; numeric strings accepted");

// apply: deployed vehicle -> operational, no issues -> no WO
db.prepare("INSERT INTO trips (id, organization_id, vehicle_id, driver_id, mission_id, odo_start, departed_at) VALUES ('t1','1pwr_lesotho','v1','ehs1','m1',1000,'x')").run();
const r1 = validateCheckin(trip(), good);
assert.ok(r1.ok);
if (r1.ok) {
  const res = applyCheckin(db, { tripId: "t1", trip: trip(), input: r1, actorName: "Fleet Lead", now: "2026-12-02T10:00:00.000Z" });
  assert.equal(res.workOrderId, null);
  assert.equal(res.vehicleStatusAfter, "operational");
}
const v1 = db.prepare("SELECT * FROM vehicles WHERE id='v1'").get() as Record<string, unknown>;
assert.equal(v1.status, "operational");
assert.equal(v1.current_location, "HQ");
assert.equal(v1.total_mileage_km, 1200);
const t1 = db.prepare("SELECT * FROM trips WHERE id='t1'").get() as Record<string, unknown>;
assert.equal(t1.distance, 200);
assert.equal(t1.checkin_at, "2026-12-02T10:00:00.000Z");
assert.equal((db.prepare("SELECT trip_id FROM missions WHERE id='m1'").get() as { trip_id: unknown }).trip_id, null);
const logs = db.prepare("SELECT entity_type, changed_by FROM status_log ORDER BY id").all() as Array<{ entity_type: string; changed_by: string }>;
assert.deepEqual(logs.map((l) => l.entity_type), ["vehicle", "trip"]);
assert.ok(logs.every((l) => l.changed_by === "Fleet Lead"), "status_log actor is the signed-in user, not the driver");
assert.equal((db.prepare("SELECT COUNT(*) AS n FROM work_orders").get() as { n: number }).n, 0);

// apply: non-deployed vehicle keeps status, location + mileage still update, issues -> WO
db.prepare("INSERT INTO trips (id, organization_id, vehicle_id, driver_id, odo_start, departed_at) VALUES ('t2','1pwr_lesotho','v2','ehs1',1000,'x')").run();
const t2 = trip({ id: "t2", vehicle_id: "v2", mission_id: null });
const r2 = validateCheckin(t2, { ...good, issuesObserved: " Brake squeal " });
assert.ok(r2.ok);
if (r2.ok) {
  const res = applyCheckin(db, { tripId: "t2", trip: t2, input: r2, actorName: "Driver", now: "2026-12-02T11:00:00.000Z" });
  assert.equal(res.vehicleStatusAfter, "in-maintenance");
  assert.ok(res.workOrderId);
}
const v2 = db.prepare("SELECT * FROM vehicles WHERE id='v2'").get() as Record<string, unknown>;
assert.equal(v2.status, "in-maintenance");
assert.equal(v2.current_location, "HQ");
assert.equal(v2.total_mileage_km, 1200);
assert.equal((db.prepare("SELECT COUNT(*) AS n FROM status_log WHERE entity_type='vehicle' AND entity_id='v2'").get() as { n: number }).n, 0, "no vehicle status_log when status unchanged");
const wo = db.prepare("SELECT * FROM work_orders").get() as Record<string, unknown>;
assert.equal(wo.type, "inspection-flagged");
assert.equal(wo.status, "reported");
assert.equal(wo.title, "Issues reported at trip check-in");
assert.equal(wo.description, "Brake squeal");
assert.equal(wo.vehicle_id, "v2");
assert.equal(wo.symptom, "Brake squeal");
assert.equal(wo.work_order_number, "WO-LS-" + new Date().getFullYear() + "-00001");
assert.equal((db.prepare("SELECT COUNT(*) AS n FROM work_order_status_history").get() as { n: number }).n, 1);

// retry is blocked by the already_checked_in gate, so no duplicate WO
const t2done = db.prepare("SELECT * FROM trips WHERE id='t2'").get() as Record<string, unknown>;
assert.equal(validateCheckin(t2done, { ...good, issuesObserved: "again" }).ok, false);

console.log("trip check-in OK");
