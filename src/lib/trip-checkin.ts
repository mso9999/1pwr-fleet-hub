import type Database from "better-sqlite3";
import { v4 as uuidv4 } from "uuid";
import { isFleetManagementRole } from "@/lib/fleet-roles";
import { allocateWorkOrderNumber } from "@/lib/work-order-numbers";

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
  const email = (user.email || "").trim();
  if (!email) return false;
  const row = db
    .prepare("SELECT 1 AS ok FROM ehs_approved_drivers WHERE id = ? AND lower(trim(email)) = lower(trim(?)) LIMIT 1")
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

/** Open trip that predates the depart endpoint: never departed and has no mission to depart from. */
export function isLegacyNoDepartureTrip(trip: Record<string, unknown>): boolean {
  return !trip.departed_at && !String(trip.mission_id ?? "").trim();
}

export class CheckinConflictError extends Error {
  constructor() {
    super("This trip has already been checked in.");
    this.name = "CheckinConflictError";
  }
}

/** PATCH /api/trips/{id} body keys (and their trips columns) that only fleet management may change. */
export const MANAGEMENT_ONLY_TRIP_EDITS: Record<string, string> = {
  driverId: "driver_id",
  odoStart: "odo_start",
  odoEnd: "odo_end",
  distance: "distance",
  arrivalLocation: "arrival_location",
  issuesObserved: "issues_observed",
  loadIn: "load_in",
  checkoutAt: "checkout_at",
  source: "source",
};

function sameTripValue(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): string => (v === null || v === undefined ? "" : String(v).trim());
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  const nx = Number(x);
  const ny = Number(y);
  return x !== "" && y !== "" && Number.isFinite(nx) && Number.isFinite(ny) && nx === ny;
}

/** Keys in a PATCH body that would change a management-only column. Unchanged values are ignored so the edit form can resend them. */
export function managementOnlyTripEdits(existing: Record<string, unknown>, body: Record<string, unknown>): string[] {
  return Object.entries(MANAGEMENT_ONLY_TRIP_EDITS)
    .filter(([key, col]) => body[key] !== undefined && !sameTripValue(existing[col], body[key]))
    .map(([key]) => key);
}

export type CheckinValidation =
  | { ok: true; odoEnd: number; arrivalLocation: string; issues: string; loadIn: string; legacyNoDeparture: boolean }
  | { ok: false; status: number; error: string; reason: string };

export function validateCheckin(
  trip: Record<string, unknown>,
  body: Record<string, unknown>,
  opts: { isManagement?: boolean } = {}
): CheckinValidation {
  const legacyNoDeparture = !trip.departed_at && Boolean(opts.isManagement) && isLegacyNoDepartureTrip(trip);
  if (!trip.departed_at && !legacyNoDeparture) {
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
    legacyNoDeparture,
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
    actorId?: string;
    now: string;
  }
): CheckinResult {
  const { tripId, trip, input, actorName, now } = args;
  const odoStart = Number(trip.odo_start ?? 0) || 0;
  const distance = input.odoEnd - odoStart;
  const vehicleId = trip.vehicle_id;

  const tx = db.transaction((): CheckinResult => {
    const upd = db
      .prepare(
        `UPDATE trips SET odo_end = ?, arrival_location = ?, checkin_at = ?, issues_observed = ?, load_in = ?, distance = ?
         WHERE id = ? AND checkin_at IS NULL`
      )
      .run(input.odoEnd, input.arrivalLocation, now, input.issues, input.loadIn, distance, tripId);
    if (upd.changes === 0) throw new CheckinConflictError();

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
      const orgId = String(trip.organization_id || "1pwr_lesotho");
      db.prepare(
        `INSERT INTO work_orders (id, organization_id, vehicle_id, title, description, type, priority, status, reported_by, downtime_start, created_at, updated_at, work_order_number, symptom)
         VALUES (?, ?, ?, ?, ?, 'inspection-flagged', 'medium', 'reported', ?, ?, ?, ?, ?, ?)`
      ).run(
        workOrderId,
        orgId,
        vehicleId,
        "Issues reported at trip check-in",
        input.issues,
        actorName,
        now,
        now,
        now,
        allocateWorkOrderNumber(db, orgId),
        input.issues
      );
      db.prepare(
        `INSERT INTO work_order_status_history (work_order_id, from_status, to_status, changed_by_id, changed_by_name, reason, changed_at)
         VALUES (?, NULL, 'reported', ?, ?, 'Work order created', ?)`
      ).run(workOrderId, args.actorId ?? "", actorName, now);
    }

    return {
      vehicleStatusBefore: before,
      vehicleStatusAfter: restore ? "operational" : before,
      workOrderId,
    };
  });
  return tx();
}
