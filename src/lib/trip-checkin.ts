import type Database from "better-sqlite3";
import { v4 as uuidv4 } from "uuid";
import { isFleetManagementRole } from "@/lib/fleet-roles";

export type CheckinUser = { id: string; email: string; role: string; name: string };

export function isCheckinManagementRole(role: string): boolean {
  const r = (role || "").toLowerCase();
  return isFleetManagementRole(r) || r === "superadmin";
}

/** trips.driver_id is an ehs_approved_drivers.id; match it to the signed-in user by email. */
export function isTripDriver(
  db: Database.Database,
  trip: { driver_id?: unknown },
  user: { id: string; email: string }
): boolean {
  const driverId = String(trip.driver_id ?? "").trim();
  if (!driverId) return false;
  if (driverId === user.id) return true;
  const email = (user.email || "").trim();
  if (!email) return false;
  const row = db
    .prepare("SELECT 1 AS ok FROM ehs_approved_drivers WHERE id = ? AND lower(email) = lower(?) LIMIT 1")
    .get(driverId, email);
  return Boolean(row);
}

export function canCheckInTrip(
  db: Database.Database,
  trip: { driver_id?: unknown },
  user: CheckinUser
): boolean {
  return isCheckinManagementRole(user.role) || isTripDriver(db, trip, user);
}

export type CheckinValidation =
  | { ok: true; odoEnd: number; arrivalLocation: string; issues: string; loadIn: string }
  | { ok: false; status: number; error: string; reason: string };

export function validateCheckin(
  trip: Record<string, unknown>,
  body: Record<string, unknown>
): CheckinValidation {
  if (!trip.departed_at) {
    return {
      ok: false,
      status: 409,
      reason: "not_departed",
      error: "This trip has not departed yet. Start the trip before checking in.",
    };
  }
  if (trip.checkin_at) {
    return {
      ok: false,
      status: 409,
      reason: "already_checked_in",
      error: "This trip has already been checked in.",
    };
  }
  const odoRaw = body.odoEnd;
  const odoEnd =
    odoRaw === undefined || odoRaw === null || (typeof odoRaw === "string" && odoRaw.trim() === "")
      ? NaN
      : Number(odoRaw);
  if (!Number.isFinite(odoEnd)) {
    return { ok: false, status: 400, reason: "odo_end_required", error: "Current ODO (odoEnd) is required and must be a number." };
  }
  const arrivalLocation = typeof body.arrivalLocation === "string" ? body.arrivalLocation.trim() : "";
  if (!arrivalLocation) {
    return { ok: false, status: 400, reason: "arrival_location_required", error: "Arrival location is required." };
  }
  const odoStart = Number(trip.odo_start ?? 0) || 0;
  if (odoEnd < odoStart) {
    return {
      ok: false,
      status: 400,
      reason: "odo_end_below_start",
      error: `Current ODO (${odoEnd}) cannot be lower than the trip's starting ODO (${odoStart}).`,
    };
  }
  return {
    ok: true,
    odoEnd,
    arrivalLocation,
    issues: typeof body.issuesObserved === "string" ? body.issuesObserved.trim() : "",
    loadIn: typeof body.loadIn === "string" ? body.loadIn : "",
  };
}

export interface CheckinResult {
  vehicleStatusBefore: string | null;
  vehicleStatusAfter: string | null;
  workOrderId: string | null;
}

/** Applies a validated check-in atomically. Caller has already authorised and validated. */
export function applyCheckin(
  db: Database.Database,
  args: {
    tripId: string;
    trip: Record<string, unknown>;
    input: { odoEnd: number; arrivalLocation: string; issues: string; loadIn: string };
    actorName: string;
    now: string;
  }
): CheckinResult {
  const { tripId, trip, input, actorName, now } = args;
  const odoStart = Number(trip.odo_start ?? 0) || 0;
  const distance = input.odoEnd - odoStart;
  const vehicleId = trip.vehicle_id;

  const tx = db.transaction((): CheckinResult => {
    db.prepare(
      `UPDATE trips SET odo_end = ?, arrival_location = ?, checkin_at = ?, issues_observed = ?, load_in = ?, distance = ?
       WHERE id = ?`
    ).run(input.odoEnd, input.arrivalLocation, now, input.issues, input.loadIn, distance, tripId);

    const missionId = trip.mission_id ? String(trip.mission_id) : "";
    if (missionId) {
      db.prepare(`UPDATE missions SET trip_id = NULL, updated_at = ? WHERE id = ? AND trip_id = ?`).run(
        now,
        missionId,
        tripId
      );
    }

    const vehicle = db.prepare("SELECT status FROM vehicles WHERE id = ?").get(vehicleId) as
      | { status: string }
      | undefined;
    const before = vehicle ? String(vehicle.status) : null;
    const restore = before === "deployed";
    if (restore) {
      db.prepare("UPDATE vehicles SET current_location = ?, status = 'operational', updated_at = ? WHERE id = ?").run(
        input.arrivalLocation,
        now,
        vehicleId
      );
      db.prepare(
        "INSERT INTO status_log (entity_type, entity_id, old_status, new_status, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).run("vehicle", vehicleId, "deployed", "operational", actorName, now);
    } else {
      db.prepare("UPDATE vehicles SET current_location = ?, updated_at = ? WHERE id = ?").run(
        input.arrivalLocation,
        now,
        vehicleId
      );
    }
    db.prepare("UPDATE vehicles SET total_mileage_km = MAX(total_mileage_km, ?) WHERE id = ?").run(
      input.odoEnd,
      vehicleId
    );

    db.prepare(
      "INSERT INTO status_log (entity_type, entity_id, old_status, new_status, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("trip", tripId, "checked-out", "checked-in", actorName, now);

    let workOrderId: string | null = null;
    if (input.issues && vehicle) {
      workOrderId = uuidv4();
      db.prepare(
        `INSERT INTO work_orders (id, organization_id, vehicle_id, title, description, type, priority, status, reported_by, downtime_start, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'inspection-flagged', 'medium', 'reported', ?, ?, ?, ?)`
      ).run(
        workOrderId,
        String(trip.organization_id || "1pwr_lesotho"),
        vehicleId,
        "Issues reported at trip check-in",
        input.issues,
        actorName,
        now,
        now,
        now
      );
    }

    return {
      vehicleStatusBefore: before,
      vehicleStatusAfter: restore ? "operational" : before,
      workOrderId,
    };
  });
  return tx();
}
