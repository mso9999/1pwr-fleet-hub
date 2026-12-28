/**
 * Mission fuel approval baseline, re-approval gates, and auto fuel PR eligibility.
 */

import type Database from "better-sqlite3";
import { isUnallocatedVehicleId, UNALLOCATED_VEHICLE_CODE } from "@/lib/mission-checkout";
import { normalizeTripShape, routeStopsEqual, type RouteStopNormalized } from "@/lib/trip-route";
import { normalizeFuelDisposition } from "@/lib/fuel-calculator";
import { resolveMissionApproverIdentity } from "@/lib/mission-user-identity";

const BUDGET_EPSILON = 0.01;

export type MissionFuelApprovalRow = {
  id: string;
  organization_id?: string;
  approval_status?: string | null;
  transport_mode?: string | null;
  fuel_budget?: number | null;
  fuel_currency?: string | null;
  fuel_disposition?: string | null;
  fuel_calculator_derived?: number | null;
  fuel_budget_at_approval?: number | null;
  fuel_route_signature_at_approval?: string | null;
  reapproval_required?: number | null;
  approved_by_id?: string | null;
  approved_by_name?: string | null;
  approved_at?: string | null;
  created_by_id?: string | null;
  trip_id?: string | null;
  assigned_vehicle_id?: string | null;
  fuel_pr_id?: string | null;
  fuel_pr_number?: string | null;
  fuel_pr_status?: string | null;
  fuel_pr_error?: string | null;
  destination?: string | null;
  departure_location?: string | null;
  trip_shape?: string | null;
};

export function inferFuelCalculatorDerivedFromSnapshot(snap: {
  fuel_budget?: number | null;
  fuel_total_km?: number | null;
  fuel_legs_json?: string | null;
}): boolean {
  if (!(Number(snap.fuel_budget) > 0)) return false;
  if (!(Number(snap.fuel_total_km) > 0)) return false;
  try {
    const legs = JSON.parse(String(snap.fuel_legs_json || "[]")) as unknown[];
    return Array.isArray(legs) && legs.length > 0;
  } catch {
    return false;
  }
}

export function missionRouteSignature(input: {
  tripShape: string;
  departureLocation: string;
  destination: string;
  stops: RouteStopNormalized[];
}): string {
  const shape = normalizeTripShape(input.tripShape);
  const origin = String(input.departureLocation || "HQ").trim().toLowerCase();
  const dest = String(input.destination || "").trim().toLowerCase();
  const stops = input.stops.map((s) => ({
    location: String(s.location || "").trim().toLowerCase(),
    loadOut: String(s.loadOut || "").trim(),
    loadIn: String(s.loadIn || "").trim(),
    notes: String(s.notes || "").trim(),
  }));
  return JSON.stringify({ shape, origin, dest, stops });
}

export function loadTripRouteSignatureInputs(
  db: Database.Database,
  tripId: string
): { tripShape: string; departureLocation: string; destination: string; stops: RouteStopNormalized[] } | null {
  const t = db
    .prepare("SELECT trip_shape, departure_location, destination FROM trips WHERE id = ?")
    .get(tripId) as { trip_shape: string; departure_location: string; destination: string } | undefined;
  if (!t) return null;
  const stopRows = db
    .prepare(
      `SELECT location, load_out, load_in, notes FROM trip_stops WHERE trip_id = ? ORDER BY stop_number`
    )
    .all(tripId) as Array<{ location: string; load_out: string; load_in: string; notes: string }>;
  const stops = stopRows.map((s) => ({
    location: String(s.location || "").trim(),
    loadOut: String(s.load_out || "").trim(),
    loadIn: String(s.load_in || "").trim(),
    notes: String(s.notes || "").trim(),
  }));
  return {
    tripShape: String(t.trip_shape || "one_way"),
    departureLocation: String(t.departure_location || "HQ"),
    destination: String(t.destination || ""),
    stops,
  };
}

export function loadMissionRouteSignatureInputs(
  db: Database.Database,
  missionId: string
): { tripShape: string; departureLocation: string; destination: string; stops: RouteStopNormalized[] } | null {
  const m = db.prepare("SELECT trip_shape, departure_location, destination FROM missions WHERE id = ?").get(missionId) as
    | { trip_shape: string; departure_location: string; destination: string }
    | undefined;
  if (!m) return null;
  const stopRows = db
    .prepare(
      `SELECT location, load_out, load_in, notes FROM mission_stops WHERE mission_id = ? ORDER BY stop_order`
    )
    .all(missionId) as Array<{ location: string; load_out: string; load_in: string; notes: string }>;
  const stops = stopRows.map((s) => ({
    location: String(s.location || "").trim(),
    loadOut: String(s.load_out || "").trim(),
    loadIn: String(s.load_in || "").trim(),
    notes: String(s.notes || "").trim(),
  }));
  return {
    tripShape: String(m.trip_shape || "one_way"),
    departureLocation: String(m.departure_location || "HQ"),
    destination: String(m.destination || ""),
    stops,
  };
}

/** Persist calculator-derived flag when a mission fuel snapshot is first written. */
export function writeFuelCalculatorDerivedFlag(
  db: Database.Database,
  missionId: string,
  derived: boolean
): void {
  db.prepare("UPDATE missions SET fuel_calculator_derived = ?, updated_at = datetime('now') WHERE id = ?").run(
    derived ? 1 : 0,
    missionId
  );
}

/** Call when a mission is approved (Fleet UI or HR integration). */
export function snapshotMissionFuelApprovalBaseline(db: Database.Database, missionId: string): void {
  const route = loadMissionRouteSignatureInputs(db, missionId);
  const m = db.prepare(
    `SELECT fuel_budget, fuel_calculator_derived FROM missions WHERE id = ?`
  ).get(missionId) as { fuel_budget: number | null; fuel_calculator_derived: number | null } | undefined;
  if (!m || !route) return;
  const sig = missionRouteSignature(route);
  const budgetAtApproval = Number(m.fuel_budget) > 0 ? Number(m.fuel_budget) : null;
  db.prepare(
    `UPDATE missions SET
       fuel_budget_at_approval = ?,
       fuel_route_signature_at_approval = ?,
       reapproval_required = 0,
       updated_at = datetime('now')
     WHERE id = ?`
  ).run(budgetAtApproval, sig, missionId);
  if (m.fuel_calculator_derived == null) {
    const full = db.prepare("SELECT fuel_budget, fuel_total_km, fuel_legs_json FROM missions WHERE id = ?").get(
      missionId
    ) as { fuel_budget: number | null; fuel_total_km: number | null; fuel_legs_json: string };
    writeFuelCalculatorDerivedFlag(db, missionId, inferFuelCalculatorDerivedFromSnapshot(full));
  }
}

export function setMissionReapprovalRequired(
  db: Database.Database,
  missionId: string,
  reason: string
): void {
  db.prepare(
    `UPDATE missions SET reapproval_required = 1, fuel_reapproval_reason = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(reason.slice(0, 500), missionId);
}

export function clearMissionReapprovalRequired(db: Database.Database, missionId: string): void {
  db.prepare(
    `UPDATE missions SET reapproval_required = 0, fuel_reapproval_reason = '', updated_at = datetime('now') WHERE id = ?`
  ).run(missionId);
}

export type TripCreateDriftInput = {
  missionTripShape: string;
  missionDestination: string;
  missionDepartureLocation: string;
  missionStops: RouteStopNormalized[];
  tripShape: string;
  destination: string;
  departureLocation: string;
  tripStops: RouteStopNormalized[];
  stopPlanChanged: boolean;
};

/**
 * Approval route baseline: stored snapshot at approve time, or the mission's
 * current route when legacy rows have an empty column (pre-migration approved missions).
 */
export function resolveFuelRouteSignatureAtApproval(db: Database.Database, missionId: string): string | null {
  const row = db
    .prepare("SELECT fuel_route_signature_at_approval FROM missions WHERE id = ?")
    .get(missionId) as { fuel_route_signature_at_approval: string | null } | undefined;
  const stored = String(row?.fuel_route_signature_at_approval || "").trim();
  if (stored) return stored;
  const missionRoute = loadMissionRouteSignatureInputs(db, missionId);
  if (!missionRoute) return null;
  return missionRouteSignature(missionRoute);
}

/** Persist route baselines for approved missions that pre-date fuel_route_signature_at_approval. */
export function backfillApprovedMissionRouteBaselines(db: Database.Database): number {
  const rows = db
    .prepare(
      `SELECT id FROM missions
       WHERE lower(COALESCE(approval_status, '')) = 'approved'
         AND trim(COALESCE(fuel_route_signature_at_approval, '')) = ''`
    )
    .all() as Array<{ id: string }>;
  const upd = db.prepare(
    "UPDATE missions SET fuel_route_signature_at_approval = ?, updated_at = datetime('now') WHERE id = ?"
  );
  let count = 0;
  for (const { id } of rows) {
    const missionRoute = loadMissionRouteSignatureInputs(db, id);
    if (!missionRoute) continue;
    upd.run(missionRouteSignature(missionRoute), id);
    count += 1;
  }
  return count;
}

/** True when the live trip route no longer matches the approval baseline (stored or mission fallback). */
export function tripRouteDriftsFromApprovalBaseline(
  db: Database.Database,
  missionId: string,
  tripId: string
): boolean {
  const baseline = resolveFuelRouteSignatureAtApproval(db, missionId);
  if (!baseline) return false;
  const tripRoute = loadTripRouteSignatureInputs(db, tripId);
  if (!tripRoute) return false;
  return missionRouteSignature(tripRoute) !== baseline;
}

export function missionDriftRequiresReapproval(input: TripCreateDriftInput): string | null {
  if (input.stopPlanChanged) {
    return "trip_route_stops_changed";
  }
  const missionSig = missionRouteSignature({
    tripShape: input.missionTripShape,
    departureLocation: input.missionDepartureLocation,
    destination: input.missionDestination,
    stops: input.missionStops,
  });
  const tripSig = missionRouteSignature({
    tripShape: input.tripShape,
    departureLocation: input.departureLocation,
    destination: input.destination,
    stops: input.tripStops,
  });
  if (missionSig !== tripSig) {
    return "trip_route_differs_from_mission_plan";
  }
  return null;
}

export function fuelBudgetIncreaseRequiresReapproval(
  approvedBudget: number | null | undefined,
  nextBudget: number | null | undefined
): boolean {
  const approved = Number(approvedBudget);
  const next = Number(nextBudget);
  if (!Number.isFinite(approved) || approved <= 0) return false;
  if (!Number.isFinite(next) || next <= 0) return false;
  return next > approved + BUDGET_EPSILON;
}

export function hasRealAssignedVehicle(m: {
  assigned_vehicle_id?: string | null;
  vehicle_id?: string | null;
  vehicle_code?: string | null;
}): boolean {
  const id = String(m.assigned_vehicle_id || m.vehicle_id || "").trim();
  if (!id) return false;
  if (isUnallocatedVehicleId(id)) return false;
  if (String(m.vehicle_code || "").toUpperCase() === UNALLOCATED_VEHICLE_CODE) return false;
  return true;
}

export function autoFuelPrDispositionAllows(disposition: string | null | undefined): boolean {
  const d = normalizeFuelDisposition(disposition);
  return d !== "in_deployment_budget";
}

export function isMissionEligibleForAutoFuelPr(
  db: Database.Database,
  m: MissionFuelApprovalRow,
  vehicleId: string,
  vehicleCode?: string | null
): { eligible: boolean; reason?: string } {
  if (String(m.approval_status || "").toLowerCase() !== "approved") {
    return { eligible: false, reason: "mission_not_approved" };
  }
  if (Number(m.reapproval_required) === 1) {
    return { eligible: false, reason: "reapproval_required" };
  }
  if ((m.transport_mode || "company_vehicle") !== "company_vehicle") {
    return { eligible: false, reason: "non_company_vehicle" };
  }
  if (!Number(m.fuel_calculator_derived)) {
    return { eligible: false, reason: "fuel_not_calculator_derived" };
  }
  if (!(Number(m.fuel_budget) > 0)) {
    return { eligible: false, reason: "no_fuel_budget" };
  }
  if (!autoFuelPrDispositionAllows(m.fuel_disposition)) {
    return { eligible: false, reason: "deployment_budget_funding" };
  }
  if (!String(m.approved_by_id || "").trim()) {
    return { eligible: false, reason: "missing_mission_approver" };
  }
  const approver = resolveMissionApproverIdentity(db, m);
  if (!approver.resolvable) {
    return { eligible: false, reason: "missing_resolvable_mission_approver" };
  }
  if (!String(m.trip_id || "").trim()) {
    return { eligible: false, reason: "no_trip" };
  }
  if (!hasRealAssignedVehicle({ assigned_vehicle_id: vehicleId, vehicle_code: vehicleCode })) {
    return { eligible: false, reason: "vehicle_not_assigned" };
  }
  const existingPr = String(m.fuel_pr_id || "").trim();
  if (existingPr) {
    return { eligible: false, reason: "fuel_pr_exists" };
  }
  return { eligible: true };
}

export function persistFuelPrResult(
  db: Database.Database,
  missionId: string,
  organizationId: string,
  result:
    | { ok: true; prId: string; prNumber: string; status: string }
    | { ok: false; error: string; retryable: boolean }
): void {
  const now = new Date().toISOString();
  if (result.ok) {
    db.prepare(
      `UPDATE missions SET fuel_pr_id = ?, fuel_pr_number = ?, fuel_pr_status = ?, fuel_pr_error = '',
       fuel_pr_created_at = ?, updated_at = ? WHERE id = ?`
    ).run(result.prId, result.prNumber, result.status, now, now, missionId);
    const row = db
      .prepare("SELECT fuel_budget, fuel_currency, approved_by_name FROM missions WHERE id = ?")
      .get(missionId) as { fuel_budget: number | null; fuel_currency: string; approved_by_name: string } | undefined;
    db.prepare(
      `INSERT INTO mission_pr_links (
         pr_id, mission_id, organization_id, pr_number, pr_status, kind, amount, currency, requestor_name, pr_created_at, synced_at
       ) VALUES (?, ?, ?, ?, ?, 'fuel', ?, ?, ?, ?, ?)
       ON CONFLICT(pr_id) DO UPDATE SET
         pr_number = excluded.pr_number,
         pr_status = excluded.pr_status,
         synced_at = excluded.synced_at`
    ).run(
      result.prId,
      missionId,
      organizationId,
      result.prNumber,
      result.status,
      row?.fuel_budget != null ? Number(row.fuel_budget) : null,
      String(row?.fuel_currency || ""),
      String(row?.approved_by_name || ""),
      now,
      now
    );
    return;
  }
  db.prepare(
    `UPDATE missions SET fuel_pr_status = ?, fuel_pr_error = ?, updated_at = ? WHERE id = ?`
  ).run(result.retryable ? "error_retryable" : "error", result.error.slice(0, 1000), now, missionId);
}