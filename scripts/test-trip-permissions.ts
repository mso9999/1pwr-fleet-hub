/**
 * Who may Create trip / Start trip: the shared pure helper AND the real route handlers (POST /api/trips,
 * POST /api/trips/[id]/depart) against a temp SQLite DB with a mocked verified user.
 * Run: npm run test:trip-permissions
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trip-perms-"));
process.env.DB_PATH = path.join(tmp, "test.db");

/* eslint-disable @typescript-eslint/no-require-imports */
const perms = require("../src/lib/trip-permissions") as typeof import("../src/lib/trip-permissions");
const authPath = require.resolve("../src/lib/server-auth");
const realAuth = require(authPath);
let current: { id: string; email: string; name: string; role: string; department: string; organizationId: string } | null = null;
require.cache[authPath]!.exports = { ...realAuth, getVerifiedFleetUser: async () => current };
const { getDb } = require("../src/lib/db") as typeof import("../src/lib/db");
const tripsRoute = require("../src/app/api/trips/route") as typeof import("../src/app/api/trips/route");
const departRoute = require("../src/app/api/trips/[id]/depart/route") as typeof import("../src/app/api/trips/[id]/depart/route");
const { NextRequest } = require("next/server") as typeof import("next/server");
/* eslint-enable @typescript-eslint/no-require-imports */

const { canCreateTripForMission, canStartTrip, normalizePersonName, missionPassengerMatch } = perms;

// ---------- pure helper ----------
const mission = {
  created_by_id: "u-req",
  passengers: "3 people, Neo Khumalo & Zanele Dube",
  personnel_manifest: JSON.stringify([
    { employee_id: "EMP-77", name: "Patricia Senger", email: "pat@1pwr.test" },
    { employee_id: "EMP-90", name: "Other Person" },
  ]),
  designated_driver_register_ids: ["drv-1"],
};
const users = {
  requester: { id: "u-req", role: "employee", name: "Rita Requester" },
  plain: { id: "u-plain", role: "employee", name: "Plain Staff" },
  fleetLead: { id: "u-fl", role: "fleet_lead", name: "Fleet Lead" },
  manager: { id: "u-mgr", role: "manager", name: "Man Ager" },
  superadmin: { id: "u-sa", role: "superadmin", name: "Super Admin" },
  paxHrId: { id: "u-p1", role: "employee", name: "Whoever", hrEmployeeIds: ["EMP-77"] },
  paxEmail: { id: "u-p2", role: "employee", name: "Whoever", email: "PAT@1pwr.test" },
  paxName: { id: "u-p3", role: "employee", name: "néo  KHUMALO" },
  paxLastFirst: { id: "u-p4", role: "employee", name: "Dube, Zanele" },
  nameLookalike: { id: "u-p5", role: "employee", name: "Neo Khumalo-Smith" },
  designated: { id: "u-d1", role: "driver", name: "Dee Driver", driverRegisterIds: ["drv-1"] },
  otherDriver: { id: "u-d2", role: "driver", name: "Odd Driver", driverRegisterIds: ["drv-2"] },
};
const trip = { driver_id: "drv-1" };

assert.equal(normalizePersonName("  Néo  Khumalo "), "khumalo neo");
assert.equal(normalizePersonName("Khumalo, Neo"), "khumalo neo");
assert.equal(missionPassengerMatch(users.paxHrId, mission), "id");
assert.equal(missionPassengerMatch(users.paxEmail, mission), "id");
assert.equal(missionPassengerMatch(users.paxName, mission), "name", "free-text name is best-effort");
assert.equal(missionPassengerMatch(users.paxLastFirst, mission), "name");
assert.equal(missionPassengerMatch(users.nameLookalike, mission), null, "no substring matching");
assert.equal(missionPassengerMatch({ id: "x", role: "employee", name: "3" }, mission), null, "head-counts are not names");
assert.equal(missionPassengerMatch({ id: "u-p9", role: "employee" }, { ...mission, personnel_manifest: [{ employee_id: "E", name: "N", user_id: "u-p9" }] }), "id");

const createExpect: Record<keyof typeof users, boolean> = {
  requester: true, plain: false, fleetLead: true, manager: true, superadmin: true,
  paxHrId: true, paxEmail: true, paxName: true, paxLastFirst: true, nameLookalike: false, designated: true, otherDriver: false,
};
const startExpect: Record<keyof typeof users, boolean> = {
  requester: true, plain: false, fleetLead: true, manager: true, superadmin: true,
  paxHrId: false, paxEmail: false, paxName: false, paxLastFirst: false, nameLookalike: false, designated: true, otherDriver: false,
};
for (const [k, u] of Object.entries(users) as Array<[keyof typeof users, (typeof users)[keyof typeof users]]>) {
  assert.equal(canCreateTripForMission(u, mission), createExpect[k], `create: ${k}`);
  assert.equal(canStartTrip(u, trip, mission), startExpect[k], `start: ${k}`);
}
assert.equal(canCreateTripForMission(null, mission), false);
assert.equal(canStartTrip(undefined, trip, mission), false);
assert.equal(canCreateTripForMission(users.requester, null), false);
assert.equal(canStartTrip({ id: "u-d1", role: "driver", driverRegisterIds: ["drv-1"] }, { driver_id: "" }, mission), false, "empty trip driver never matches");
console.log("trip-permissions helper tests passed");

// ---------- real route handlers on a temp DB ----------
const db = getDb();
const ORG = "1pwr_lesotho";
db.prepare("INSERT INTO ehs_approved_drivers (id, organization_id, hr_employee_id, email, display_name) VALUES (?,?,?,?,?)").run("drv-1", ORG, "EMP-5", "dee@1pwr.test", "Dee Driver");
db.prepare("INSERT INTO ehs_approved_drivers (id, organization_id, hr_employee_id, email, display_name) VALUES (?,?,?,?,?)").run("drv-2", ORG, "EMP-6", "odd@1pwr.test", "Odd Driver");
db.prepare("INSERT INTO vehicles (id, organization_id, code, make, model, license_plate, status) VALUES (?,?,?,?,?,?,?)").run("veh-1", ORG, "LS-1", "Toyota", "Hilux", "P1", "operational");

const route = (u: { id: string; role: string; name: string; email?: string } | null) => {
  current = u ? { email: `${u.id}@1pwr.test`, department: "", organizationId: ORG, ...u } : null;
};
const asUser = {
  requester: { id: "u-req", role: "employee", name: "Rita Requester", email: "rita@1pwr.test" },
  plain: { id: "u-plain", role: "employee", name: "Plain Staff", email: "plain@1pwr.test" },
  fleetLead: { id: "u-fl", role: "fleet_lead", name: "Fleet Lead", email: "fl@1pwr.test" },
  passenger: { id: "u-pax", role: "employee", name: "Patricia Senger", email: "pat@1pwr.test" },
  designated: { id: "u-drv", role: "driver", name: "Dee Driver", email: "dee@1pwr.test" },
  otherDriver: { id: "u-odd", role: "driver", name: "Odd Driver", email: "odd@1pwr.test" },
};

// The depart route writes trips.updated_at, which a freshly created schema lacks (production has it from older migrations).
if (!(db.prepare("PRAGMA table_info(trips)").all() as Array<{ name: string }>).some((c) => c.name === "updated_at")) {
  db.exec("ALTER TABLE trips ADD COLUMN updated_at TEXT");
}

let seq = 0;
function newMission(): string {
  const id = `m-${++seq}`;
  db.prepare(
    `INSERT INTO missions (id, organization_id, title, destination, departure_location, departure_date, approval_status, lifecycle_status, status,
       created_by_id, created_by_name, passengers, personnel_manifest)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, ORG, "Test", "Tosing", "HQ", "2026-12-20", "approved", "active", "planned", "u-req", "Rita Requester", "Patricia Senger",
    JSON.stringify([{ employee_id: "EMP-77", name: "Patricia Senger", email: "pat@1pwr.test" }]));
  db.prepare(
    `INSERT INTO driver_vehicle_checks (id, organization_id, vehicle_id, mission_id, driver_id, direction, check_date, created_at)
     VALUES (?,?,?,?,?,'departing','2026-12-15','2026-12-15 08:00:00')`
  ).run(`dvc-${id}`, ORG, "veh-1", id, "drv-1");
  return id;
}

async function post(body: unknown): Promise<Response> {
  return tripsRoute.POST(new NextRequest("http://x/api/trips", { method: "POST", body: JSON.stringify(body) }));
}
const createBody = (missionId: string) => ({
  organizationId: ORG, missionId, driverName: "Dee Driver", driverId: "drv-1", passengers: "Patricia Senger",
  departureLocation: "HQ", destination: "Tosing", odoStart: 100,
});

async function main(): Promise<void> {
  // unauthenticated
  route(null);
  assert.equal((await post(createBody(newMission()))).status, 401);

  // Create trip: forbidden
  for (const k of ["plain", "otherDriver"] as const) {
    route(asUser[k]);
    const m = newMission();
    const res = await post(createBody(m));
    assert.equal(res.status, 403, `create forbidden for ${k}`);
    assert.equal(((await res.json()) as { code: string }).code, "create_trip_forbidden");
    assert.equal((db.prepare("SELECT trip_id FROM missions WHERE id = ?").get(m) as { trip_id: string | null }).trip_id, null, "no trip created");
    const draft = await post({ ...createBody(m), action: "saveDraft" });
    assert.equal(draft.status, 403, `draft forbidden for ${k}`);
  }
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM trips").get() as { c: number }).c, 0, "no trip rows from forbidden calls");

  // Create trip: allowed (requester, passenger by HR email on the manifest, fleet management, designated driver)
  const created: Record<string, string> = {};
  for (const k of ["requester", "passenger", "fleetLead", "designated"] as const) {
    route(asUser[k]);
    const res = await post(createBody(newMission()));
    assert.equal(res.status, 201, `create allowed for ${k}: ${res.status}`);
    created[k] = ((await res.json()) as { id: string }).id;
  }
  route(asUser.requester);
  assert.equal((await post({ ...createBody(newMission()), action: "saveDraft" })).status, 201, "requester may save a draft for the mission");

  // Start trip
  for (const k of ["plain", "passenger", "otherDriver"] as const) {
    route(asUser[k]);
    const res = await departRoute.POST(
      new NextRequest("http://x", { method: "POST", body: "{}" }),
      { params: Promise.resolve({ id: created.requester }) }
    );
    assert.equal(res.status, 403, `start forbidden for ${k}`);
    assert.equal(((await res.json()) as { code: string }).code, "start_trip_forbidden");
  }
  // Fleet allocation + departing checklist so the existing readiness gates are satisfied for the allowed roles.
  let vi = 0;
  for (const tid of Object.values(created)) {
    const t = db.prepare("SELECT mission_id FROM trips WHERE id = ?").get(tid) as { mission_id: string };
    const vid = `veh-t${++vi}`; // one vehicle per trip so one departure does not block the next
    db.prepare("INSERT INTO vehicles (id, organization_id, code, make, model, license_plate, status) VALUES (?,?,?,?,?,?,?)").run(vid, ORG, `LS-T${vi}`, "Toyota", "Hilux", `PT${vi}`, "operational");
    db.prepare("UPDATE trips SET vehicle_id = ? WHERE id = ?").run(vid, tid);
    db.prepare("UPDATE missions SET assigned_vehicle_id = ? WHERE id = ?").run(vid, t.mission_id);
    db.prepare("UPDATE driver_vehicle_checks SET vehicle_id = ?, trip_id = ?, check_date = date('now'), created_at = datetime('now') WHERE mission_id = ?").run(vid, tid, t.mission_id);
  }
  const startStatuses: Record<string, number> = {};
  for (const k of ["requester", "fleetLead", "designated"] as const) {
    route(asUser[k]);
    const res = await departRoute.POST(
      new NextRequest("http://x", { method: "POST", body: "{}" }),
      { params: Promise.resolve({ id: created[k === "requester" ? "requester" : k === "fleetLead" ? "fleetLead" : "designated"] }) }
    );
    startStatuses[k] = res.status;
    const body = (await res.json()) as { code?: string; error?: string };
    assert.notEqual(body.code, "start_trip_forbidden", `start allowed for ${k}`);
    assert.equal(res.status, 200, `start allowed for ${k}: ${res.status} ${body.error}`);
  }
  console.log("  start-trip statuses past the permission gate:", JSON.stringify(startStatuses));
  console.log("trip-permissions route tests passed");
}

main()
  .then(() => fs.rmSync(tmp, { recursive: true, force: true }))
  .catch((err) => {
    console.error(err);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(1);
  });
