/**
 * "Cancel trip (did not travel)": a trip that never departed can be cancelled by the people
 * responsible for it. The row is kept (lifecycle_status = 'cancelled'); nothing is deleted.
 *
 * Who: fleet management for the trip's organization (manager, admin, fleet lead, superadmin),
 * the mission's requester, whoever created the trip (this covers passengers who create trips),
 * and the trip's driver. The route enforces this server-side; the UI only hides the button.
 */
import type Database from "better-sqlite3";
import { isFleetManagementForOrg } from "@/lib/fleet-lead-scope";
import { recordMutation, type MutationActor } from "@/lib/record-mutation-log";
import { closeUnallocatedRequests } from "@/lib/stale-allocation-job";

export type CancelUser = { id: string; email: string; role: string; organizationId?: string | null; name?: string; department?: string };

export const TRIP_CANCEL_DEFAULT_REASON = "Did not travel";

type TripRow = Record<string, unknown>;

function emailMatchesDriver(db: Database.Database, driverId: string, email: string): boolean {
  if (!driverId.trim() || !email.trim()) return false;
  return !!db
    .prepare("SELECT 1 AS ok FROM ehs_approved_drivers WHERE id = ? AND lower(trim(email)) = lower(trim(?)) LIMIT 1")
    .get(driverId, email);
}

function tripCreatorId(db: Database.Database, tripId: string): string {
  const row = db
    .prepare(
      `SELECT actor_id FROM record_mutation_log
       WHERE entity_type = 'trip' AND entity_id = ? AND action = 'create' ORDER BY created_at ASC LIMIT 1`,
    )
    .get(tripId) as { actor_id?: string } | undefined;
  return String(row?.actor_id || "");
}

export function canCancelTrip(db: Database.Database, trip: TripRow, user: CancelUser): boolean {
  const org = String(trip.organization_id || "");
  if (isFleetManagementForOrg(db, org, { email: user.email, role: user.role, organizationId: user.organizationId })) return true;
  if (user.id) {
    const missionId = String(trip.mission_id || "").trim();
    if (missionId) {
      const m = db.prepare("SELECT created_by_id FROM missions WHERE id = ?").get(missionId) as { created_by_id?: string } | undefined;
      if (m && String(m.created_by_id || "") === user.id) return true;
    }
    if (tripCreatorId(db, String(trip.id)) === user.id) return true;
  }
  return emailMatchesDriver(db, String(trip.driver_id || ""), user.email);
}

export type CancelOutcome =
  | { ok: true; closedMission: boolean; missionId: string | null }
  | { ok: false; status: number; reason: "not_found" | "forbidden" | "departed" | "checked_in" | "not_active" };

/** Cancel a never-departed trip. `closeMission` (default true) also withdraws the linked mission. */
export function cancelTripDidNotTravel(
  db: Database.Database,
  tripId: string,
  user: CancelUser,
  opts: { reason?: string; closeMission?: boolean; nowIso?: string } = {},
): CancelOutcome {
  const trip = db.prepare("SELECT * FROM trips WHERE id = ?").get(tripId) as TripRow | undefined;
  if (!trip) return { ok: false, status: 404, reason: "not_found" };
  if (!canCancelTrip(db, trip, user)) return { ok: false, status: 403, reason: "forbidden" };
  if (String(trip.checkin_at || "").trim()) return { ok: false, status: 409, reason: "checked_in" };
  if (String(trip.departed_at || "").trim()) return { ok: false, status: 409, reason: "departed" };
  if (String(trip.lifecycle_status || "active").toLowerCase() !== "active") return { ok: false, status: 409, reason: "not_active" };

  const nowIso = opts.nowIso ?? new Date().toISOString();
  const reason = String(opts.reason || "").trim().slice(0, 500) || TRIP_CANCEL_DEFAULT_REASON;
  const closeMission = opts.closeMission !== false;
  const actor: MutationActor = {
    id: user.id || "",
    name: user.name || user.email || "",
    role: user.role || "",
    department: user.department || "",
  };
  const missionId = String(trip.mission_id || "").trim();
  const org = String(trip.organization_id || "");

  const tx = db.transaction((): boolean => {
    db.prepare(
      `UPDATE trips SET lifecycle_status = 'cancelled', cancelled_at = ?, cancel_reason = ?
       WHERE id = ? AND departed_at IS NULL AND (checkin_at IS NULL OR trim(checkin_at) = '')`,
    ).run(nowIso, reason, tripId);
    db.prepare(
      "INSERT INTO status_log (entity_type, entity_id, old_status, new_status, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("trip", tripId, "planned", "cancelled", actor.name, nowIso);

    let closed = false;
    if (missionId) {
      db.prepare("UPDATE missions SET trip_id = NULL, updated_at = ? WHERE id = ? AND trip_id = ?").run(nowIso, missionId, tripId);
      if (closeMission) {
        const upd = db
          .prepare(
            `UPDATE missions SET approval_status = 'cancelled', lifecycle_status = 'withdrawn', rejection_reason = ?, updated_at = ?
             WHERE id = ? AND lower(COALESCE(lifecycle_status, 'active')) = 'active'`,
          )
          .run(`Trip cancelled: ${reason}`, nowIso, missionId);
        closed = upd.changes > 0;
        if (closed) {
          db.prepare(
            "UPDATE vehicle_reservations SET status = 'superseded', updated_at = ? WHERE mission_id = ? AND status = 'active'",
          ).run(nowIso, missionId);
          closeUnallocatedRequests(db, missionId, `Trip cancelled: ${reason}`, nowIso);
          recordMutation(db, {
            entityType: "mission",
            entityId: missionId,
            organizationId: org,
            action: "update",
            actor,
            before: { lifecycle_status: "active" },
            after: { lifecycle_status: "withdrawn", approval_status: "cancelled", viaTripId: tripId },
            reason: "trip_cancelled_did_not_travel",
          });
        }
      }
    }
    recordMutation(db, {
      entityType: "trip",
      entityId: tripId,
      organizationId: org,
      action: "trip_cancel",
      actor,
      before: { lifecycle_status: "active", departed_at: null },
      after: { lifecycle_status: "cancelled", reason, closedMission: closed, missionId: missionId || null },
      reason,
    });
    return closed;
  });
  const closedMission = tx();
  return { ok: true, closedMission, missionId: missionId || null };
}
