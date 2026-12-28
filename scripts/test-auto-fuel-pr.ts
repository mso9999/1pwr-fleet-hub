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

function insertApprovedMission(
  db: import("better-sqlite3").Database,
  missionId: string,
  opts: { approvedById?: string; tripId?: string | null } = {}
): void {
  const approvedById = opts.approvedById ?? "approver-1";
  db.prepare(
    `INSERT INTO missions (
       id, ref, organization_id, title, destination, departure_location, departure_date, return_date,
       mission_type, passengers, loadout_summary, notes, status, approval_status,
       mission_profile, trip_shape, required_vehicle_class, rr_status, transport_mode,
       fuel_budget, fuel_currency, fuel_disposition, fuel_total_km, fuel_legs_json, fuel_calculator_derived,
       fuel_budget_at_approval, reapproval_required, approved_by_id, approved_by_name, approved_at,
       created_by_id, created_by_name, trip_id, created_at, updated_at
     ) VALUES (
       ?, ?, ?, 'Test', 'Site B', 'HQ', '2026-08-01', '2026-08-03', 'field', 'A', '', '',
       'planned', 'approved', 'field', 'one_way', '4wd', 'na', 'company_vehicle',
       1200, 'LSL', 'pr_requested', 240, '[{"from":"HQ","to":"Site B","km":120,"source":"road"}]', 1,
       1200, 0, ?, 'Approver One', '2026-07-25T10:00:00Z',
       'creator-1', 'Creator', ?, datetime('now'), datetime('now')
     )`
  ).run(missionId, `M-${missionId.slice(0, 8)}`, ORG, approvedById, opts.tripId ?? null);
}

async function main(): Promise<void> {
  const [
    { getDb },
    fuelApproval,
    { tryAutoCreateApprovedFuelPr },
    checkout,
    prFuel,
    integrationPayload,
    { requestAutoApprovedFuelPr },
  ] = await Promise.all([
    import("../src/lib/db"),
    import("../src/lib/mission-fuel-approval"),
    import("../src/lib/mission-fuel-auto-pr"),
    import("../src/lib/mission-checkout"),
    import("../src/lib/pr-fuel-auto-create"),
    import("../src/lib/mission-integration-payload"),
    import("../src/lib/pr-fuel-auto-create"),
  ]);

  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO organizations (id,name,code,country,currency,timezone_offset,active) VALUES (?, 'T','T','LS','LSL',2,1)`
  ).run(ORG);
  db.prepare(
    `INSERT INTO vehicles (id, organization_id, code, make, model, license_plate, status, asset_class, is_synthetic)
     VALUES (?, ?, 'LS-01', 'Toyota', 'Hilux', 'X', 'operational', '4wd', 0)`
  ).run(VEHICLE, ORG);
  db.prepare(
    `INSERT INTO users (id, firebase_uid, email, name, role, organization_id) VALUES
     ('approver-1', 'fb-approver-uid', 'approver@test.com', 'Approver', 'admin', ?),
     ('creator-1', 'fb-creator-uid', 'creator@test.com', 'Creator', 'driver', ?)`
  ).run(ORG, ORG);

  const missionId = uuidv4();
  const tripId = uuidv4();
  insertApprovedMission(db, missionId, { tripId });
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_id, driver_name, odo_start, departure_location, destination,
     mission_type, mission_profile, trip_shape, passengers, load_out, load_in, checkout_at, mission_id)
     VALUES (?, ?, ?, '', 'Driver', 0, 'HQ', 'Site B', 'field', 'field', 'one_way', 'A', '', '', datetime('now'), ?)`
  ).run(tripId, ORG, VEHICLE, missionId);
  fuelApproval.snapshotMissionFuelApprovalBaseline(db, missionId);

  const payload = integrationPayload.missionRowToIntegrationPayload(
    db,
    db.prepare("SELECT * FROM missions WHERE id = ?").get(missionId) as Record<string, unknown>
  );
  assert.equal(payload.mission_approver_uid, "fb-approver-uid");
  assert.equal(payload.mission_approver_email, "approver@test.com");
  assert.equal(payload.created_by_firebase_uid, "fb-creator-uid");
  assert.equal(payload.created_by_email, "creator@test.com");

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
  insertApprovedMission(db, driftMission2);
  fuelApproval.setMissionReapprovalRequired(db, driftMission2, "trip_route_stops_changed");
  const driftRow = db.prepare("SELECT * FROM missions WHERE id = ?").get(driftMission2);
  const blocked = fuelApproval.isMissionEligibleForAutoFuelPr(
    db,
    driftRow as Parameters<typeof fuelApproval.isMissionEligibleForAutoFuelPr>[1],
    VEHICLE,
    "LS-01"
  );
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reason, "reapproval_required");

  const integrationMission = uuidv4();
  insertApprovedMission(db, integrationMission, { approvedById: "integration" });
  const integrationRow = db.prepare("SELECT * FROM missions WHERE id = ?").get(integrationMission);
  const integrationBlocked = fuelApproval.isMissionEligibleForAutoFuelPr(
    db,
    integrationRow as Parameters<typeof fuelApproval.isMissionEligibleForAutoFuelPr>[1],
    VEHICLE,
    "LS-01"
  );
  assert.equal(integrationBlocked.eligible, false);
  assert.equal(integrationBlocked.reason, "missing_resolvable_mission_approver");

  let fetchCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls += 1;
    const url = String(input);
    assert.ok(url.includes("/fuel-purchase-requests/auto"));
    const body = JSON.parse(String(init?.body || "{}")) as {
      paymentMethod?: string;
      status?: string;
      mission_approver_uid?: string;
    };
    assert.equal(body.paymentMethod, "cash");
    assert.equal(body.status, "APPROVED");
    assert.equal(body.mission_approver_uid, "fb-approver-uid");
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

  const legacyBaselineMission = uuidv4();
  const legacyBaselineTrip = uuidv4();
  insertApprovedMission(db, legacyBaselineMission, { tripId: legacyBaselineTrip });
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_name, odo_start, departure_location, destination,
     mission_type, mission_profile, trip_shape, passengers, load_out, load_in, checkout_at, mission_id)
     VALUES (?, ?, ?, 'Driver', 0, 'HQ', 'Site B', 'field', 'field', 'one_way', 'A', '', '', datetime('now'), ?)`
  ).run(legacyBaselineTrip, ORG, VEHICLE, legacyBaselineMission);
  db.prepare("UPDATE missions SET fuel_route_signature_at_approval = '' WHERE id = ?").run(legacyBaselineMission);
  assert.equal(
    fuelApproval.tripRouteDriftsFromApprovalBaseline(db, legacyBaselineMission, legacyBaselineTrip),
    false
  );
  db.prepare("UPDATE trips SET destination = ? WHERE id = ?").run("Site C", legacyBaselineTrip);
  assert.equal(
    fuelApproval.tripRouteDriftsFromApprovalBaseline(db, legacyBaselineMission, legacyBaselineTrip),
    true
  );

  const backfillMission = uuidv4();
  insertApprovedMission(db, backfillMission);
  assert.equal(
    String(
      (
        db.prepare("SELECT fuel_route_signature_at_approval FROM missions WHERE id = ?").get(backfillMission) as {
          fuel_route_signature_at_approval: string;
        }
      ).fuel_route_signature_at_approval
    ),
    ""
  );
  fuelApproval.backfillApprovedMissionRouteBaselines(db);
  assert.ok(
    String(
      (
        db.prepare("SELECT fuel_route_signature_at_approval FROM missions WHERE id = ?").get(backfillMission) as {
          fuel_route_signature_at_approval: string;
        }
      ).fuel_route_signature_at_approval
    ).length > 0
  );

  const tripDriftMission = uuidv4();
  const tripDriftTrip = uuidv4();
  insertApprovedMission(db, tripDriftMission, { tripId: tripDriftTrip });
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_name, odo_start, departure_location, destination,
     mission_type, mission_profile, trip_shape, passengers, load_out, load_in, checkout_at, mission_id)
     VALUES (?, ?, ?, 'Driver', 0, 'HQ', 'Site B', 'field', 'field', 'one_way', 'A', '', '', datetime('now'), ?)`
  ).run(tripDriftTrip, ORG, VEHICLE, tripDriftMission);
  fuelApproval.snapshotMissionFuelApprovalBaseline(db, tripDriftMission);
  db.prepare("UPDATE trips SET destination = ? WHERE id = ?").run("Site C", tripDriftTrip);
  const driftBlock = await tryAutoCreateApprovedFuelPr(db, {
    missionId: tripDriftMission,
    tripId: tripDriftTrip,
    vehicleId: VEHICLE,
  });
  assert.equal(driftBlock.created, false);
  assert.equal(driftBlock.reason, "trip_route_differs_from_approval_baseline");
  assert.equal(
    Number(
      (db.prepare("SELECT reapproval_required FROM missions WHERE id = ?").get(tripDriftMission) as {
        reapproval_required: number;
      }).reapproval_required
    ),
    1
  );

  global.fetch = async () =>
    new Response(JSON.stringify({ prId: "pr-pending", prNumber: "PO-P", status: "PENDING" }), { status: 409 });
  const conflictPending = await requestAutoApprovedFuelPr({
    fleetMissionId: "m",
    fleetTripId: "t",
    organizationId: ORG,
    vehicleId: VEHICLE,
    fuelBudget: 1,
    fuelCurrency: "LSL",
    status: "APPROVED",
    approver: { id: "approver-1", name: "A", email: "approver@test.com" },
    missionApproverUid: "fb-approver-uid",
    missionApproverEmail: "approver@test.com",
    missionApprovedAt: new Date().toISOString(),
  });
  assert.equal(conflictPending.ok, false);

  global.fetch = async () =>
    new Response(JSON.stringify({ prId: "pr-409", prNumber: "PO-409", status: "APPROVED" }), { status: 409 });
  const conflictOk = await requestAutoApprovedFuelPr({
    fleetMissionId: "m2",
    fleetTripId: "t2",
    organizationId: ORG,
    vehicleId: VEHICLE,
    fuelBudget: 1,
    fuelCurrency: "LSL",
    status: "APPROVED",
    approver: { id: "approver-1", name: "A", email: "approver@test.com" },
    missionApproverUid: "fb-approver-uid",
    missionApproverEmail: "approver@test.com",
    missionApprovedAt: new Date().toISOString(),
  });
  assert.equal(conflictOk.ok, true);
  if (conflictOk.ok) assert.equal(conflictOk.data.status, "APPROVED");

  global.fetch = async () =>
    new Response(JSON.stringify({ error: "upstream down" }), { status: 503 });
  const errMission = uuidv4();
  const errTrip = uuidv4();
  insertApprovedMission(db, errMission, { tripId: errTrip });
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_name, odo_start, departure_location, destination,
     mission_type, mission_profile, trip_shape, passengers, load_out, load_in, checkout_at, mission_id)
     VALUES (?, ?, ?, 'Driver', 0, 'HQ', 'Site B', 'field', 'field', 'one_way', 'A', '', '', datetime('now'), ?)`
  ).run(errTrip, ORG, VEHICLE, errMission);
  fuelApproval.snapshotMissionFuelApprovalBaseline(db, errMission);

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
  insertApprovedMission(db, unallocMission, { tripId: unallocTrip });
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_name, odo_start, departure_location, destination,
     mission_type, mission_profile, trip_shape, passengers, load_out, load_in, checkout_at, mission_id)
     VALUES (?, ?, ?, 'Driver', 0, 'HQ', 'Site B', 'field', 'field', 'one_way', 'A', '', '', datetime('now'), ?)`
  ).run(unallocTrip, ORG, UNALLOC, unallocMission);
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

  const listRows = [db.prepare("SELECT * FROM missions WHERE id = ?").get(missionId) as Record<string, unknown>];
  const listPayload = listRows.map((row) => integrationPayload.missionRowToIntegrationPayload(db, row));
  assert.ok(Array.isArray(listPayload));
  assert.equal(listPayload.length, 1);

  function shouldSnapshotApprovalBaseline(prev: string, next: string): boolean {
    return prev !== "approved" && next === "approved";
  }
  assert.equal(shouldSnapshotApprovalBaseline("approved", "approved"), false);
  assert.equal(shouldSnapshotApprovalBaseline("pending", "approved"), true);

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