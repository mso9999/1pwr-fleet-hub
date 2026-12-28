import type Database from "better-sqlite3";
import {
  isMissionEligibleForAutoFuelPr,
  persistFuelPrResult,
  type MissionFuelApprovalRow,
} from "@/lib/mission-fuel-approval";
import { requestAutoApprovedFuelPr, DEFAULT_FUEL_PR_PAYMENT_METHOD } from "@/lib/pr-fuel-auto-create";
import { isUnallocatedVehicleId } from "@/lib/mission-checkout";

function loadMissionRow(db: Database.Database, missionId: string): MissionFuelApprovalRow | null {
  return db.prepare("SELECT * FROM missions WHERE id = ?").get(missionId) as MissionFuelApprovalRow | null;
}

function approverEmail(db: Database.Database, approverId: string): string | null {
  if (!approverId || approverId === "integration") return null;
  const row = db.prepare("SELECT email FROM users WHERE id = ?").get(approverId) as { email: string } | undefined;
  return row?.email ? String(row.email) : null;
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

  const eligibility = isMissionEligibleForAutoFuelPr(m, input.vehicleId, input.vehicleCode);
  if (!eligibility.eligible) {
    return { attempted: false, created: false, reason: eligibility.reason };
  }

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
      email: approverEmail(db, approverId),
    },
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