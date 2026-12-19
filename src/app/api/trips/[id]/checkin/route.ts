import { resolveIdParam } from "@/lib/human-ref";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { recordMutation, actorFrom } from "@/lib/record-mutation-log";
import {
  applyCheckin,
  canCheckInTrip,
  CheckinConflictError,
  isCheckinManagementRole,
  validateCheckin,
} from "@/lib/trip-checkin";

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const { id: rawId } = await params;
  const user = await getVerifiedFleetUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const db = getDb();
  const id = resolveIdParam(db, "T", rawId);
  const trip = db.prepare("SELECT * FROM trips WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!trip) return NextResponse.json({ error: "Trip not found" }, { status: 404 });

  if (!canCheckInTrip(db, trip, user)) {
    return NextResponse.json(
      { error: "Only the trip's driver or fleet management can check in this trip.", reason: "forbidden" },
      { status: 403 }
    );
  }

  const checked = validateCheckin(trip, body, { isManagement: isCheckinManagementRole(user.role) });
  if (!checked.ok) {
    return NextResponse.json({ error: checked.error, reason: checked.reason }, { status: checked.status });
  }

  const now = new Date().toISOString();
  const actor = actorFrom(user);
  let result;
  try {
    result = applyCheckin(db, {
      tripId: id,
      trip,
      input: checked,
      actorName: actor.name,
      actorId: user.id,
      now,
    });
  } catch (err) {
    if (err instanceof CheckinConflictError) {
      return NextResponse.json({ error: err.message, reason: "already_checked_in" }, { status: 409 });
    }
    throw err;
  }

  const updated = db.prepare(`
    SELECT t.*, v.code as vehicle_code FROM trips t JOIN vehicles v ON t.vehicle_id = v.id WHERE t.id = ?
  `).get(id);

  recordMutation(db, {
    entityType: "trip",
    entityId: id,
    organizationId: String(trip.organization_id ?? ""),
    action: "checkin",
    actor,
    before: {
      checkin_at: trip.checkin_at,
      odo_end: trip.odo_end,
      vehicle_status: result.vehicleStatusBefore,
    },
    after: {
      odo_end: checked.odoEnd,
      arrival_location: checked.arrivalLocation,
      checkin_at: now,
      vehicle_status: result.vehicleStatusAfter,
      work_order_id: result.workOrderId,
      ...(checked.legacyNoDeparture ? { legacy_no_departure_checkin: true } : {}),
    },
  });

  return NextResponse.json(updated);
}
