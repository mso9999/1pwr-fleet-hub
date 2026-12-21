/**
 * "Cancel trip (did not travel)": who may cancel, only before departure, mission handled like a withdrawal,
 * audit, nothing deleted. Temp fixture DB only. Run: npm run test:trip-cancel
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { messages } from "../src/i18n/messages";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-trip-cancel-"));
process.env.DB_PATH = path.join(tmpDir, "test.db");

const ORG = "1pwr_lesotho";

async function main(): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  const { cancelTripDidNotTravel, canCancelTrip } = await import("../src/lib/trip-cancel");
  const { recordMutation } = await import("../src/lib/record-mutation-log");
  const { loadUnclosedCandidates } = await import("../src/lib/unclosed-candidates");
  const db: Database.Database = getDb();

  db.prepare(
    `INSERT OR REPLACE INTO organizations (id,name,code,country,currency,timezone_offset,active,route_origin_lat,route_origin_lng)
     VALUES (?, 'Lesotho','LS','LS','LSL',2,1,0,0)`,
  ).run(ORG);
  db.prepare(
    `INSERT INTO vehicles (id,organization_id,code,make,model,license_plate,status,asset_class,is_synthetic)
     VALUES ('v1',?,'V-1','Toyota','Hilux','T','operational','4wd',0)`,
  ).run(ORG);
  const addUser = db.prepare("INSERT INTO users (id, email, name, role, organization_id) VALUES (?, ?, ?, ?, ?)");
  addUser.run("u-req", "req@1pwr.test", "Req", "driver", ORG);
  addUser.run("u-creator", "creator@1pwr.test", "Passenger Creator", "driver", ORG);
  addUser.run("u-driver", "driver@1pwr.test", "Dri Ver", "driver", ORG);
  addUser.run("u-plain", "plain@1pwr.test", "Plain", "driver", ORG);
  addUser.run("u-fleet", "fleet@1pwr.test", "Fleet", "fleet_lead", ORG);
  addUser.run("u-fleet-zm", "fleetzm@1pwr.test", "Fleet ZM", "fleet_lead", "1pwr_zambia");
  addUser.run("u-mgr", "mgr@1pwr.test", "Mgr", "manager", "1pwr_zambia");
  addUser.run("u-super", "super@1pwr.test", "Super", "superadmin", ORG);
  db.prepare(
    `INSERT INTO ehs_approved_drivers (id, organization_id, hr_employee_id, email, display_name) VALUES ('drv-1', ?, 'E1', 'driver@1pwr.test', 'Dri Ver')`,
  ).run(ORG);

  let n = 0;
  const seed = (id: string, o: { departed?: boolean; checkin?: boolean } = {}): void => {
    n += 1;
    const ref = String(n).padStart(3, "0");
    db.prepare(
      `INSERT INTO missions (id, organization_id, title, destination, departure_date, return_date, approval_status, lifecycle_status,
         status, trip_id, created_by_id, created_by_name, ref)
       VALUES (?, ?, 'M', 'Tosing', '2026-12-01', '2026-12-02', 'approved', 'active', 'planned', ?, 'u-req', 'Req', ?)`,
    ).run(`m-${id}`, ORG, `t-${id}`, `261201-M${ref}-TOS-LS`);
    db.prepare(
      `INSERT INTO trips (id, organization_id, vehicle_id, driver_id, driver_name, odo_start, departure_location, destination,
         checkout_at, mission_id, departed_at, checkin_at, ref)
       VALUES (?, ?, 'v1', 'drv-1', 'Dri Ver', 0, 'HQ', 'Tosing', '2026-11-30T08:00:00Z', ?, ?, ?, ?)`,
    ).run(`t-${id}`, ORG, `m-${id}`, o.departed ? "2026-12-01T08:00:00Z" : null, o.checkin ? "2026-12-02T08:00:00Z" : null, `261130-T${ref}-TOS-LS`);
    db.prepare(
      `INSERT INTO vehicle_reservations (id, organization_id, vehicle_id, mission_id, start_date, end_date, status) VALUES (?, ?, 'v1', ?, '2026-12-01', '2026-12-02', 'active')`,
    ).run(`res-${id}`, ORG, `m-${id}`);
  };
  const as = (id: string, role: string, email: string, organizationId = ORG) => ({ id, role, email, organizationId, name: id });
  const users = {
    requester: as("u-req", "driver", "req@1pwr.test"),
    creator: as("u-creator", "driver", "creator@1pwr.test"),
    driver: as("u-driver", "driver", "driver@1pwr.test"),
    plain: as("u-plain", "driver", "plain@1pwr.test"),
    fleet: as("u-fleet", "fleet_lead", "fleet@1pwr.test"),
    fleetOtherOrg: as("u-fleet-zm", "fleet_lead", "fleetzm@1pwr.test", "1pwr_zambia"),
    manager: as("u-mgr", "manager", "mgr@1pwr.test", "1pwr_zambia"),
    superadmin: as("u-super", "superadmin", "super@1pwr.test"),
  };

  // The creator is found through the trip's create audit entry (a passenger can create the trip).
  seed("auth");
  recordMutation(db, { entityType: "trip", entityId: "t-auth", organizationId: ORG, action: "create", actor: { id: "u-creator", name: "Passenger Creator", role: "driver", department: "" } });
  const tripRow = db.prepare("SELECT * FROM trips WHERE id = 't-auth'").get() as Record<string, unknown>;
  const allowed: Record<string, boolean> = {};
  for (const [name, u] of Object.entries(users)) allowed[name] = canCancelTrip(db, tripRow, u);
  assert.deepEqual(allowed, {
    requester: true,
    creator: true,
    driver: true,
    plain: false,
    fleet: true,
    fleetOtherOrg: false,
    manager: true,
    superadmin: true,
  });

  // Forbidden: 403 and nothing changes.
  const denied = cancelTripDidNotTravel(db, "t-auth", users.plain);
  assert.deepEqual(denied, { ok: false, status: 403, reason: "forbidden" });
  assert.equal((db.prepare("SELECT lifecycle_status AS s FROM trips WHERE id = 't-auth'").get() as { s: string }).s, "active");
  assert.deepEqual(cancelTripDidNotTravel(db, "t-auth", users.fleetOtherOrg), { ok: false, status: 403, reason: "forbidden" });
  assert.deepEqual(cancelTripDidNotTravel(db, "nope", users.fleet), { ok: false, status: 404, reason: "not_found" });

  // Departed or checked-in trips cannot be cancelled by anyone.
  seed("out", { departed: true });
  seed("done", { departed: true, checkin: true });
  assert.deepEqual(cancelTripDidNotTravel(db, "t-out", users.superadmin), { ok: false, status: 409, reason: "departed" });
  assert.deepEqual(cancelTripDidNotTravel(db, "t-done", users.superadmin), { ok: false, status: 409, reason: "checked_in" });

  const total = (): number => (db.prepare("SELECT (SELECT COUNT(*) FROM trips) + (SELECT COUNT(*) FROM missions) AS n").get() as { n: number }).n;
  const rows = total();

  // Requester cancels: trip cancelled (kept), mission withdrawn, reservation freed, audit written.
  const ok = cancelTripDidNotTravel(db, "t-auth", users.requester, { reason: "Meeting moved online", nowIso: "2026-12-15T08:00:00.000Z" });
  assert.deepEqual(ok, { ok: true, closedMission: true, missionId: "m-auth" });
  assert.equal(total(), rows, "nothing is deleted");
  const t = db.prepare("SELECT lifecycle_status, cancelled_at, cancel_reason, departed_at FROM trips WHERE id = 't-auth'").get() as Record<string, unknown>;
  assert.equal(t.lifecycle_status, "cancelled");
  assert.equal(t.cancel_reason, "Meeting moved online");
  assert.equal(t.departed_at, null);
  const m = db.prepare("SELECT lifecycle_status, approval_status, trip_id FROM missions WHERE id = 'm-auth'").get() as Record<string, unknown>;
  assert.deepEqual(m, { lifecycle_status: "withdrawn", approval_status: "cancelled", trip_id: null });
  assert.equal((db.prepare("SELECT status FROM vehicle_reservations WHERE id = 'res-auth'").get() as { status: string }).status, "superseded");
  const audit = db.prepare("SELECT actor_id, reason, after_json FROM record_mutation_log WHERE action = 'trip_cancel' AND entity_id = 't-auth'").get() as { actor_id: string; reason: string; after_json: string };
  assert.equal(audit.actor_id, "u-req");
  assert.equal(audit.reason, "Meeting moved online");
  assert.equal(JSON.parse(audit.after_json).closedMission, true);
  assert.deepEqual(cancelTripDidNotTravel(db, "t-auth", users.requester), { ok: false, status: 409, reason: "not_active" });
  assert.ok(!loadUnclosedCandidates(db).some((c) => c.id === "t-auth" || c.id === "m-auth"), "cancelled trip and withdrawn mission are closed out");
  const vehicle = db.prepare("SELECT status FROM vehicles WHERE id = 'v1'").get() as { status: string };
  assert.equal(vehicle.status, "operational");

  // closeMission=false: the mission stays open with no trip, reservation kept, trip default reason.
  seed("keep");
  const keep = cancelTripDidNotTravel(db, "t-keep", users.fleet, { closeMission: false });
  assert.deepEqual(keep, { ok: true, closedMission: false, missionId: "m-keep" });
  assert.equal((db.prepare("SELECT cancel_reason AS r FROM trips WHERE id = 't-keep'").get() as { r: string }).r, "Did not travel");
  assert.deepEqual(db.prepare("SELECT lifecycle_status, approval_status, trip_id FROM missions WHERE id = 'm-keep'").get(), {
    lifecycle_status: "active",
    approval_status: "approved",
    trip_id: null,
  });
  assert.equal((db.prepare("SELECT status FROM vehicle_reservations WHERE id = 'res-keep'").get() as { status: string }).status, "active");
  assert.ok(loadUnclosedCandidates(db).some((c) => c.kind === "mission" && c.id === "m-keep"), "an open mission with no trip is still tracked");

  // Driver and creator can cancel their own never-departed trip; a departed trip's cancel stays blocked.
  seed("drv");
  assert.equal(cancelTripDidNotTravel(db, "t-drv", users.driver).ok, true);

  // The route is a thin shell over the same function (server-side gate, 403 for the rest).
  const route = fs.readFileSync(path.join(__dirname, "..", "src", "app", "api", "trips", "[id]", "cancel", "route.ts"), "utf8");
  assert.ok(route.includes("cancelTripDidNotTravel") && route.includes("getVerifiedFleetUser") && route.includes("result.status"));
  assert.ok(!/\bDELETE\b/.test(fs.readFileSync(path.join(__dirname, "..", "src", "lib", "trip-cancel.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")));

  // EN / FR strings for the button and the dialog.
  const keys = ["button", "title", "body", "reasonLabel", "closeMission", "confirm", "keep", "done", "failed"] as const;
  for (const locale of ["en", "fr"] as const) {
    const tree = messages[locale] as unknown as { unclosed: { cancel: Record<string, string> }; requestNext: { action: Record<string, string> } };
    for (const k of keys) assert.ok(tree.unclosed.cancel[k]?.length > 0, `${locale}.unclosed.cancel.${k}`);
    assert.ok(tree.requestNext.action.cancelTrip.length > 0);
  }

  console.log("trip-cancel: all checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
