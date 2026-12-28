import type Database from "better-sqlite3";
import {
  isMissionEligibleForAutoFuelPr,
  persistFuelPrResult,
  tripRouteDriftsFromApprovalBaseline,
  setMissionReapprovalRequired,
  type MissionFuelApprovalRow,
} from "@/lib/mission-fuel-approval";
import { requestAutoApprovedFuelPr, DEFAULT_FUEL_PR_PAYMENT_METHOD } from "@/lib/pr-fuel-auto-create";
import { isUnallocatedVehicleId } from "@/lib/mission-checkout";
import {
  resolveMissionApproverIdentity,
  resolveMissionCreatorIdentity,
} from "@/lib/mission-user-identity";

function loadMissionRow(db: Database.Database, missionId: string): MissionFuelApprovalRow | null {
  return db.prepare("SELECT * FROM missions WHERE id = ?").get(missionId) as MissionFuelApprovalRow | null;
}

export async function tryAutoCreateApprovedFuelPr(
  db: Database.Database,
  input: {
    missionId: string;
    tripId: string;
    vehicleId: string;
    vehicleCode?: string | null;
    force?: boolean;
  }
): Promise<{ attempted: boolean; created: boolean; reason?: string }> {
  if (isUnallocatedVehicleId(input.vehicleId)) {
    return { attempted: false, created: false, reason: "unallocated_vehicle" };
  }

  const m = loadMissionRow(db, input.missionId);
  if (!m) return { attempted: false, created: false, reason: "mission_not_found" };

  if (!input.force && String(m.fuel_pr_id || "").trim()) {
    return { attempted: false, created: false, reason: "fuel_pr_exists" };
  }
  if (input.force && String(m.fuel_pr_status || "") !== "error_retryable") {
    if (String(m.fuel_pr_id || "").trim()) {
      return { attempted: false, created: false, reason: "fuel_pr_exists" };
    }
  }

  const eligibility = isMissionEligibleForAutoFuelPr(db, m, input.vehicleId, input.vehicleCode);
  if (!eligibility.eligible) {
    return { attempted: false, created: false, reason: eligibility.reason };
  }

  if (tripRouteDriftsFromApprovalBaseline(db, input.missionId, input.tripId)) {
    setMissionReapprovalRequired(db, input.missionId, "trip_route_differs_from_approval_baseline");
    return { attempted: false, created: false, reason: "trip_route_differs_from_approval_baseline" };
  }

  const approverResolved = resolveMissionApproverIdentity(db, m);
  const approverIdentity = approverResolved.identity;
  if (!approverResolved.resolvable || !approverIdentity) {
    return { attempted: false, created: false, reason: "missing_resolvable_mission_approver" };
  }

  const creatorIdentity = resolveMissionCreatorIdentity(db, m);
  const approverId = String(m.approved_by_id || "").trim();
  const orgId = String(m.organization_id || "1pwr_lesotho");
  const litersRow = db.prepare("SELECT fuel_liters FROM missions WHERE id = ?").get(input.missionId) as
    | { fuel_liters: number | null }
    | undefined;

  const result = await requestAutoApprovedFuelPr({
    fleetMissionId: input.missionId,
    fleetTripId: input.tripId,
    organizationId: orgId,
    vehicleId: input.vehicleId,
    vehicleCode: input.vehicleCode || undefined,
    fuelBudget: Number(m.fuel_budget),
    fuelCurrency: String(m.fuel_currency || "LSL"),
    fuelLiters: litersRow?.fuel_liters ?? null,
    paymentMethod: DEFAULT_FUEL_PR_PAYMENT_METHOD,
    status: "APPROVED",
    approver: {
      id: approverId,
      name: String(m.approved_by_name || approverId),
      email: approverIdentity.email,
    },
    missionApproverUid: approverIdentity.firebaseUid,
    missionApproverEmail: approverIdentity.email,
    missionCreatedById: creatorIdentity?.fleetUserId ?? String(m.created_by_id || ""),
    missionCreatedByEmail: creatorIdentity?.email ?? null,
    missionCreatedByFirebaseUid: creatorIdentity?.firebaseUid ?? null,
    missionApprovedAt: String(m.approved_at || new Date().toISOString()),
  });

  if (result.ok) {
    persistFuelPrResult(db, input.missionId, orgId, {
      ok: true,
      prId: result.data.prId,
      prNumber: result.data.prNumber,
      status: result.data.status,
    });
    return { attempted: true, created: true };
  }

  persistFuelPrResult(db, input.missionId, orgId, {
    ok: false,
    error: result.error,
    retryable: result.retryable,
  });
  return { attempted: true, created: false, reason: result.error };
}

/** After vehicle assignment + optional fuel recompute. */
export async function afterMissionVehicleAssigned(
  db: Database.Database,
  missionId: string,
  vehicleId: string,
  opts: { vehicleCode?: string | null; tripId?: string | null } = {}
): Promise<void> {
  const m = loadMissionRow(db, missionId);
  if (!m) return;
  const tripId = String(opts.tripId || m.trip_id || "").trim();
  if (!tripId) return;
  await tryAutoCreateApprovedFuelPr(db, { missionId, tripId, vehicleId, vehicleCode: opts.vehicleCode });
}