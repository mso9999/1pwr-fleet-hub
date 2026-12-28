import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-auto-fuel-pr-"));
process.env.DB_PATH = path.join(tmpDir, "test.db");
process.env.FLEET_INTEGRATION_API_KEY = "test-integration-key-12";
process.env.PR_API_BASE_URL = "https://pr.test.local";

const ORG = "auto_fuel_org";
const VEHICLE = "veh_auto_fuel";
const UNALLOC = `unallocated_${ORG}`;

async function main(): Promise<void> {
  const [{ getDb }, fuelApproval, { tryAutoCreateApprovedFuelPr }, checkout, prFuel] = await Promise.all([
    import("../src/lib/db"),
    import("../src/lib/mission-fuel-approval"),
    import("../src/lib/mission-fuel-auto-pr"),
    import("../src/lib/mission-checkout"),
    import("../src/lib/pr-fuel-auto-create"),
  ]);

  const db = getDb();
  const cols = new Set(
    (db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  for (const c of [
    "fuel_calculator_derived",
    "fuel_budget_at_approval",
    "reapproval_required",
    "fuel_pr_id",
    "fuel_pr_number",
    "fuel_pr_status",
  ]) {
    assert.ok(cols.has(c), `missing missions.${c}`);
  }

  db.prepare(
    `INSERT OR REPLACE INTO organizations (id,name,code,country,currency,timezone_offset,active) VALUES (?, 'T','T','LS','LSL',2,1)`
  ).run(ORG);
  db.prepare(
    `INSERT INTO vehicles (id, organization_id, code, make, model, license_plate, status, asset_class, is_synthetic)
     VALUES (?, ?, 'LS-01', 'Toyota', 'Hilux', 'X', 'operational', '4wd', 0)`
  ).run(VEHICLE, ORG);
  const missionId = uuidv4();
  db.prepare(
    `INSERT INTO missions (
       id, ref, organization_id, title, destination, departure_location, departure_date, return_date,
       mission_type, passengers, loadout_summary, notes, status, approval_status,
       mission_profile, trip_shape, required_vehicle_class, rr_status, transport_mode,
       fuel_budget, fuel_currency, fuel_disposition, fuel_total_km, fuel_legs_json, fuel_calculator_derived,
       fuel_budget_at_approval, reapproval_required, approved_by_id, approved_by_name, approved_at,
       created_by_id, created_by_name, created_at, updated_at
     ) VALUES (
       ?, 'M-T', ?, 'Test', 'Site B', 'HQ', '2026-08-01', '2026-08-03', 'field', 'A', '', '',
       'planned', 'approved', 'field', 'one_way', '4wd', 'na', 'company_vehicle',
       1200, 'LSL', 'pr_requested', 240, '[{"from":"HQ","to":"Site B","km":120,"source":"road"}]', 1,
       1200, 0, 'approver-1', 'Approver One', '2026-07-25T10:00:00Z',
       'creator', 'Creator', datetime('now'), datetime('now')
     )`
  ).run(missionId, ORG);

  const tripId = uuidv4();
  checkout.ensureUnallocatedVehicle(db, ORG);
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_id, driver_name, odo_start, departure_location, destination,
     mission_type, mission_profile, trip_shape, passengers, load_out, load_in, checkout_at, mission_id)
     VALUES (?, ?, ?, '', 'Driver', 0, 'HQ', 'Site B', 'field', 'field', 'one_way', 'A', '', '', datetime('now'), ?)`
  ).run(tripId, ORG, VEHICLE, missionId);
  db.prepare("UPDATE missions SET trip_id = ? WHERE id = ?").run(tripId, missionId);

  const drift = fuelApproval.missionDriftRequiresReapproval({
    missionTripShape: "one_way",
    missionDestination: "Site B",
    missionDepartureLocation: "HQ",
    missionStops: [],
    tripShape: "one_way",
    destination: "Site C",
    departureLocation: "HQ",
    tripStops: [],
    stopPlanChanged: false,
  });
  assert.equal(drift, "trip_route_differs_from_mission_plan");

  const driftMission2 = uuidv4();
  db.prepare(
    `INSERT INTO missions (
       id, ref, organization_id, title, destination, departure_location, departure_date, return_date,
       mission_type, passengers, status, approval_status, mission_profile, trip_shape, required_vehicle_class,
       rr_status, transport_mode, fuel_budget, fuel_calculator_derived, fuel_budget_at_approval, reapproval_required,
       approved_by_id, approved_by_name, approved_at, created_by_id, created_by_name, created_at, updated_at
     ) VALUES (
       ?, 'M-R', ?, 'R', 'Site B', 'HQ', '2026-08-01', '2026-08-03', 'field', 'A', 'planned', 'approved',
       'field', 'one_way', '4wd', 'na', 'company_vehicle', 500, 1, 500, 0,
       'approver-1', 'Approver', datetime('now'), 'c', 'C', datetime('now'), datetime('now')
     )`
  ).run(driftMission2, ORG);
  fuelApproval.setMissionReapprovalRequired(db, driftMission2, "trip_route_stops_changed");
  const driftRow = db.prepare("SELECT * FROM missions WHERE id = ?").get(driftMission2);
  const blocked = fuelApproval.isMissionEligibleForAutoFuelPr(
    driftRow as Parameters<typeof fuelApproval.isMissionEligibleForAutoFuelPr>[0],
    VEHICLE,
    "LS-01"
  );
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reason, "reapproval_required");

  let fetchCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls += 1;
    const url = String(input);
    assert.ok(url.includes("/fuel-purchase-requests/auto"));
    const body = JSON.parse(String(init?.body || "{}")) as { paymentMethod?: string; status?: string };
    assert.equal(body.paymentMethod, "cash");
    assert.equal(body.status, "APPROVED");
    return new Response(JSON.stringify({ prId: "pr-fuel-1", prNumber: "PO-FUEL-1", status: "APPROVED" }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };

  const created = await tryAutoCreateApprovedFuelPr(db, {
    missionId,
    tripId,
    vehicleId: VEHICLE,
    vehicleCode: "LS-01",
  });
  assert.equal(created.created, true);
  assert.equal(fetchCalls, 1);

  const row1 = db.prepare("SELECT fuel_pr_id, fuel_pr_number FROM missions WHERE id = ?").get(missionId) as {
    fuel_pr_id: string;
    fuel_pr_number: string;
  };
  assert.equal(row1.fuel_pr_id, "pr-fuel-1");
  assert.equal(row1.fuel_pr_number, "PO-FUEL-1");

  const again = await tryAutoCreateApprovedFuelPr(db, {
    missionId,
    tripId,
    vehicleId: VEHICLE,
    vehicleCode: "LS-01",
  });
  assert.equal(again.created, false);
  assert.equal(fetchCalls, 1, "idempotent — no second PR create");

  global.fetch = async () =>
    new Response(JSON.stringify({ error: "upstream down" }), { status: 503 });
  const errMission = uuidv4();
  const errTrip = uuidv4();
  db.prepare(
    `INSERT INTO missions (
       id, ref, organization_id, title, destination, departure_location, departure_date, return_date,
       mission_type, passengers, status, approval_status, mission_profile, trip_shape, required_vehicle_class,
       rr_status, transport_mode, fuel_budget, fuel_currency, fuel_disposition, fuel_calculator_derived,
       fuel_budget_at_approval, reapproval_required, approved_by_id, approved_by_name, approved_at,
       created_by_id, created_by_name, created_at, updated_at, trip_id
     ) VALUES (
       ?, 'M-E', ?, 'E', 'Site B', 'HQ', '2026-08-01', '2026-08-03', 'field', 'A', 'planned', 'approved',
       'field', 'one_way', '4wd', 'na', 'company_vehicle', 800, 'LSL', 'pr_requested', 1, 800, 0,
       'approver-1', 'Approver', datetime('now'), 'c', 'C', datetime('now'), datetime('now'), ?
     )`
  ).run(errMission, ORG, errTrip);
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_id, driver_name, odo_start, departure_location, destination,
     mission_type, mission_profile, trip_shape, passengers, load_out, load_in, checkout_at, mission_id)
     VALUES (?, ?, ?, '', 'Driver', 0, 'HQ', 'Site B', 'field', 'field', 'one_way', 'A', '', '', datetime('now'), ?)`
  ).run(errTrip, ORG, VEHICLE, errMission);

  const failed = await tryAutoCreateApprovedFuelPr(db, {
    missionId: errMission,
    tripId: errTrip,
    vehicleId: VEHICLE,
  });
  assert.equal(failed.created, false);
  const errRow = db.prepare("SELECT fuel_pr_status, fuel_pr_error FROM missions WHERE id = ?").get(errMission) as {
    fuel_pr_status: string;
    fuel_pr_error: string;
  };
  assert.equal(errRow.fuel_pr_status, "error_retryable");
  assert.ok(errRow.fuel_pr_error.length > 0);

  const unallocMission = uuidv4();
  const unallocTrip = uuidv4();
  checkout.ensureUnallocatedVehicle(db, ORG);
  db.prepare(
    `INSERT INTO missions (
       id, ref, organization_id, title, destination, departure_location, departure_date, return_date,
       mission_type, passengers, status, approval_status, mission_profile, trip_shape, required_vehicle_class,
       rr_status, transport_mode, fuel_budget, fuel_calculator_derived, fuel_budget_at_approval,
       approved_by_id, approved_by_name, approved_at, created_by_id, created_by_name, created_at, updated_at, trip_id
     ) VALUES (
       ?, 'M-U', ?, 'U', 'Site B', 'HQ', '2026-08-01', '2026-08-03', 'field', 'A', 'planned', 'approved',
       'field', 'one_way', '4wd', 'na', 'company_vehicle', 600, 1, 600,
       'approver-1', 'Approver', datetime('now'), 'c', 'C', datetime('now'), datetime('now'), ?
     )`
  ).run(unallocMission, ORG, unallocTrip);
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_id, driver_name, odo_start, departure_location, destination,
     mission_type, mission_profile, trip_shape, passengers, load_out, load_in, checkout_at, mission_id)
     VALUES (?, ?, ?, '', 'Driver', 0, 'HQ', 'Site B', 'field', 'field', 'one_way', 'A', '', '', datetime('now'), ?)`
  ).run(unallocTrip, ORG, UNALLOC, unallocMission);
  global.fetch = originalFetch;
  let unallocCalls = 0;
  global.fetch = async () => {
    unallocCalls += 1;
    return new Response("{}", { status: 201 });
  };
  const unallocRes = await tryAutoCreateApprovedFuelPr(db, {
    missionId: unallocMission,
    tripId: unallocTrip,
    vehicleId: UNALLOC,
  });
  assert.equal(unallocRes.attempted, false);
  assert.equal(unallocCalls, 0);

  global.fetch = originalFetch;
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  assert.equal(prFuel.DEFAULT_FUEL_PR_PAYMENT_METHOD, "cash");
  console.log("Auto fuel PR tests OK.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});