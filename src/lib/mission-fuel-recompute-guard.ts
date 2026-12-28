import type Database from "better-sqlite3";
import { recomputeMissionFuel } from "@/lib/fuel-estimate";
import {
  fuelBudgetIncreaseRequiresReapproval,
  setMissionReapprovalRequired,
} from "@/lib/mission-fuel-approval";
import { afterMissionVehicleAssigned } from "@/lib/mission-fuel-auto-pr";

export async function recomputeMissionFuelWithReapprovalGate(
  db: Database.Database,
  missionId: string
): Promise<void> {
  const before = db.prepare(
    "SELECT fuel_budget_at_approval, fuel_budget FROM missions WHERE id = ?"
  ).get(missionId) as { fuel_budget_at_approval: number | null; fuel_budget: number | null } | undefined;
  const approvedBaseline = before?.fuel_budget_at_approval ?? before?.fuel_budget ?? null;
  await recomputeMissionFuel(db, missionId);
  const after = db.prepare("SELECT fuel_budget FROM missions WHERE id = ?").get(missionId) as
    | { fuel_budget: number | null }
    | undefined;
  if (fuelBudgetIncreaseRequiresReapproval(approvedBaseline, after?.fuel_budget)) {
    setMissionReapprovalRequired(db, missionId, "vehicle_fuel_budget_increased");
  }
}

export async function onMissionVehicleAllocated(
  db: Database.Database,
  missionId: string,
  vehicleId: string,
  vehicleCode?: string | null
): Promise<void> {
  await recomputeMissionFuelWithReapprovalGate(db, missionId);
  const reapproval = db.prepare("SELECT reapproval_required FROM missions WHERE id = ?").get(missionId) as
    | { reapproval_required: number }
    | undefined;
  if (Number(reapproval?.reapproval_required) === 1) return;
  await afterMissionVehicleAssigned(db, missionId, vehicleId, { vehicleCode });
}