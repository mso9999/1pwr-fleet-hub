import type Database from "better-sqlite3";
import {
  resolveMissionApproverIdentity,
  resolveMissionCreatorIdentity,
} from "@/lib/mission-user-identity";

export type MissionIntegrationPayload = Record<string, unknown>;

export function missionRowToIntegrationPayload(
  db: Database.Database,
  row: Record<string, unknown>
): MissionIntegrationPayload {
  const approverResolved = resolveMissionApproverIdentity(db, row);
  const approverIdentity = approverResolved.identity;
  const creatorIdentity = resolveMissionCreatorIdentity(db, row);
  const approverId = String(row.approved_by_id || "").trim();

  let assignedVehicleCode: string | null = null;
  const assignedVehicleId = String(row.assigned_vehicle_id || "").trim() || null;
  if (assignedVehicleId) {
    const v = db.prepare("SELECT code FROM vehicles WHERE id = ?").get(assignedVehicleId) as { code: string } | undefined;
    assignedVehicleCode = v?.code ? String(v.code) : null;
  }

  const tripId = String(row.trip_id || "").trim() || null;
  let tripVehicleId: string | null = null;
  let tripVehicleCode: string | null = null;
  if (tripId) {
    const t = db
      .prepare(
        `SELECT t.vehicle_id, v.code AS vehicle_code FROM trips t LEFT JOIN vehicles v ON v.id = t.vehicle_id WHERE t.id = ?`
      )
      .get(tripId) as { vehicle_id: string; vehicle_code: string | null } | undefined;
    tripVehicleId = t?.vehicle_id ? String(t.vehicle_id) : null;
    tripVehicleCode = t?.vehicle_code ? String(t.vehicle_code) : null;
  }

  const fuelPrId = String(row.fuel_pr_id || "").trim() || null;
  const fuelPrNumber = String(row.fuel_pr_number || "").trim() || null;

  return {
    ...row,
    approved_by: row.approved_by_name ?? "",
    approved_by_id: approverId || null,
    approved_by_email: approverIdentity?.email ?? null,
    mission_approver_uid: approverIdentity?.firebaseUid ?? null,
    mission_approver_email: approverIdentity?.email ?? null,
    created_by_email: creatorIdentity?.email ?? null,
    created_by_firebase_uid: creatorIdentity?.firebaseUid ?? null,
    approved_at: row.approved_at ?? null,
    fuel_calculator_derived: Number(row.fuel_calculator_derived) === 1,
    reapproval_required: Number(row.reapproval_required) === 1,
    fuel_reapproval_reason: row.fuel_reapproval_reason ?? "",
    trip_id: tripId,
    assigned_vehicle_id: assignedVehicleId,
    assigned_vehicle_code: assignedVehicleCode,
    trip_vehicle_id: tripVehicleId,
    trip_vehicle_code: tripVehicleCode,
    fuel_pr_id: fuelPrId,
    fuel_pr_number: fuelPrNumber,
    fuel_pr_status: row.fuel_pr_status ?? "",
    fuel_pr_error: row.fuel_pr_error ?? "",
  };
}