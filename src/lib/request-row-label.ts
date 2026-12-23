/**
 * Row status for every item in the /vehicle-requests tile lists (shown next to the human-readable
 * reference, src/lib/human-ref.ts). Client-safe pure functions; tested in scripts/test-tile-next-action.ts.
 */
import { needsVehicleAllocation, type TileMission } from "@/lib/request-tiles";

const lc = (v: unknown): string => String(v ?? "").trim().toLowerCase();

export type RowStatusKey =
  | "awaitingApproval"
  | "revisionRequested"
  | "awaitingTrip"
  | "noVehicle"
  | "vehicleAllocated"
  | "tripOut"
  | "pastReturn"
  | "deferred"
  | "capacityCancelled"
  | "checkoutHold"
  | "archivedUnclosed"
  | "rejected"
  | "withdrawn"
  | "requested"
  | "assigned"
  | "completed"
  | "cancelled"
  | "other";

export type RowStatusMission = TileMission & {
  trip_departed_at?: string | null;
  trip_checkin_at?: string | null;
  return_date?: string | null;
};

/** True for a trip that has left and not been checked in (the existing next-owner `in_progress` state). */
function isTripOut(m: Pick<RowStatusMission, "trip_departed_at" | "trip_checkin_at">): boolean {
  return !!String(m.trip_departed_at || "").trim() && !String(m.trip_checkin_at || "").trim();
}

export function isPastReturn(m: Pick<RowStatusMission, "return_date">, todayYmd: string): boolean {
  const r = String(m.return_date || "").slice(0, 10);
  return !!r && r < todayYmd;
}

/** i18n key suffix under `requestNext.status.*` for a mission row. */
export function missionStatusKey(m: RowStatusMission, todayYmd: string): RowStatusKey {
  const life = lc(m.lifecycle_status);
  if (life === "deferred") return "deferred";
  if (life === "capacity_cancelled") return "capacityCancelled";
  if (life === "checkout_hold") return "checkoutHold";
  if (life === "archived_unclosed") return "archivedUnclosed";
  if (life === "withdrawn") return "withdrawn";
  const approval = lc(m.approval_status || "pending");
  if (approval === "rejected") return "rejected";
  if (approval === "cancelled") return "withdrawn";
  if (approval === "revision_requested") return "revisionRequested";
  if (approval !== "approved") return "awaitingApproval";
  if (!String(m.trip_id || "").trim()) return "awaitingTrip";
  if (needsVehicleAllocation(m)) return "noVehicle";
  if (isTripOut(m)) return isPastReturn(m, todayYmd) ? "pastReturn" : "tripOut";
  return "vehicleAllocated";
}

/** Same for a driver logistics (pool queue) request row. */
export function logisticsStatusKey(r: { status?: string | null; assigned_vehicle_id?: string | null; display_assigned_vehicle_id?: string | null }): RowStatusKey {
  const s = lc(r.status);
  const hasVehicle = !!String(r.display_assigned_vehicle_id || r.assigned_vehicle_id || "").trim();
  if (s === "requested") return "requested";
  if (s === "approved") return hasVehicle ? "assigned" : "noVehicle";
  if (s === "assigned" || s === "completed" || s === "rejected" || s === "cancelled") return s;
  return "other";
}
