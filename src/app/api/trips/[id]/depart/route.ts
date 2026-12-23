import { resolveIdParam } from "@/lib/human-ref";
import { NextRequest, NextResponse } from "next/server";
import { issuedProvisionalDriverBlock } from "@/lib/approved-drivers";
import { evaluateTransmissionGate } from "@/lib/transmission-scope";
import { getDb } from "@/lib/db";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { START_TRIP_FORBIDDEN, canStartTrip } from "@/lib/trip-permissions";
import { loadMissionTripFacts, loadTripActor } from "@/lib/trip-permissions-db";
import { recordMutation, actorFrom } from "@/lib/record-mutation-log";
import { evaluateReadinessForMissionLinkedTrip } from "@/lib/mission-deployment-readiness";
import { canOverridePrerequisite } from "@/lib/vehicle-check-approvers";
import { evaluateTrackerDepartureDiscrepancy } from "@/lib/trip-departure";

/**
 * POST /api/trips/[id]/depart
 *
 * Records the actual physical departure moment for a trip that was checked out
 * earlier (often the previous evening). Re-runs the mission-linked readiness
 * gate at departure time so a stale pre-departure checklist (>24h) blocks the
 * wheel-roll unless an approver overrides. Then cross-checks the vehicle's
 * tracker history against the planned departure date and records any
 * discrepancy on the trip row.
 *
 * Supports optional backdating: if the request body includes a `departedAt`
 * ISO string, that value is used for the trip's `departed_at` field instead of
 * the current time. All audit timestamps (updated_at, status_log.changed_at,
 * mutation_log.created_at) always use the actual real-world time so the audit
 * trail records *who* backdated *when*, even though the deployment date itself
 * is in the past.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const { id: rawId } = await params;
  const user = await getVerifiedFleetUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const id = resolveIdParam(getDb(), "T", rawId);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const db = getDb();
  const trip = db
    .prepare("SELECT * FROM trips WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  if (!trip) {
    return NextResponse.json({ error: "Trip not found" }, { status: 404 });
  }

  const missionFacts = loadMissionTripFacts(db, String(trip.mission_id || ""));
  if (!canStartTrip(loadTripActor(db, user), { driver_id: String(trip.driver_id || "") }, missionFacts)) {
    return NextResponse.json({ error: START_TRIP_FORBIDDEN, code: "start_trip_forbidden" }, { status: 403 });
  }

  if (trip.departed_at) {
    return NextResponse.json(
      {
        error: "This trip has already departed.",
        departedAt: trip.departed_at,
        reason: "already_departed",
      },
      { status: 409 }
    );
  }

  if (trip.checkin_at) {
    return NextResponse.json(
      { error: "This trip has already been checked in and cannot depart.", reason: "already_checked_in" },
      { status: 409 }
    );
  }

  const tripLife = String(trip.lifecycle_status || "active").toLowerCase();
  if (tripLife !== "active") {
    return NextResponse.json(
      {
        error:
          tripLife === "archived_unclosed"
            ? "This trip was archived because it was never closed out. Fleet management must reactivate it first."
            : "This trip was cancelled and cannot depart.",
        reason: tripLife === "archived_unclosed" ? "trip_archived" : "trip_cancelled",
      },
      { status: 409 }
    );
  }

  const organizationId = String(trip.organization_id || "1pwr_lesotho");
  const vehicleId = String(trip.vehicle_id || "");
  const missionId = String(trip.mission_id || "");
  const plannedDepartureDate =
    String(trip.planned_departure_date || "").slice(0, 10) || null;

  if (!vehicleId || !missionId) {
    return NextResponse.json(
      { error: "Trip is missing a vehicle or mission link; cannot run the readiness gate.", reason: "missing_link" },
      { status: 400 }
    );
  }

  const now = new Date().toISOString();
  const check = db.prepare(`SELECT driver_id FROM driver_vehicle_checks
    WHERE organization_id = ? AND vehicle_id = ? AND trip_id = ? AND direction = 'departing'
    ORDER BY created_at DESC LIMIT 1`).get(organizationId, vehicleId, id) as { driver_id?: string } | undefined;
  const missionWindow = db.prepare("SELECT return_date FROM missions WHERE id = ?")
    .get(missionId) as { return_date?: string } | undefined;
  for (const operatorId of new Set([String(trip.driver_id || ""), check?.driver_id || ""])) {
    const blocked = issuedProvisionalDriverBlock(db, organizationId, operatorId, {
      vehicleId, throughDate: String(trip.expected_return_at || missionWindow?.return_date || ""), now: new Date(now),
    });
    if (blocked) return NextResponse.json({ error: blocked, reason: "provisional_driver" }, { status: 409 });
  }
  if (check?.driver_id) {
    const gate = evaluateTransmissionGate(db, { organizationId, vehicleId, operatorId: check.driver_id });
    if (gate.status === "blocked") return NextResponse.json({ error: gate.detail, reason: "transmission_scope" }, { status: 409 });
  }

  // --- Optional backdating ------------------------------------------------
  // If the caller supplies a `departedAt` ISO string, use that as the
  // departure timestamp instead of "now". This lets teams record a
  // departure that happened earlier (e.g. they forgot to click "Start
  // trip" yesterday). The actual-time audit trail is preserved because
  // `updated_at`, `status_log.changed_at`, and `mutation_log.created_at`
  // all use `now` (real time), not the backdated value.
  const backdatedRaw = String(body.departedAt || body.departed_at || "").trim();
  let departedAt = now; // default: real-time departure
  let isBackdated = false;
  if (backdatedRaw) {
    const parsed = new Date(backdatedRaw);
    if (Number.isNaN(parsed.getTime())) {
      return NextResponse.json(
        { error: "The provided departure date is not a valid date.", reason: "invalid_departed_at" },
        { status: 400 }
      );
    }
    if (parsed.getTime() > Date.now()) {
      return NextResponse.json(
        { error: "Departure date cannot be in the future.", reason: "future_departed_at" },
        { status: 400 }
      );
    }
    departedAt = parsed.toISOString();
    isBackdated = departedAt !== now;
  }

  const readiness = evaluateReadinessForMissionLinkedTrip(db, {
    organizationId,
    missionId,
    vehicleId,
    checkDate: now.slice(0, 10),
    referenceNow: new Date(now),
  });

  let overrideApplied = false;
  const overrideReason = String(body.overrideReason || "").trim();

  if (!readiness.ok) {
    // The mission_approval gate is policy-hard: vehicles must not be deployed
    // without the mission getting logged and approved. An approver cannot
    // override a non-approved mission — they have to approve the mission
    // first. The trip-linked checklist is also policy-hard: exceptions may
    // be approved, but the checklist itself cannot be skipped.
    const missionApprovalGate = readiness.gates.find(
      (g) => g.id === "mission_approval" && g.status !== "satisfied"
    );
    if (missionApprovalGate) {
      return NextResponse.json(
        {
          error:
            "Mission is not approved. Approve the mission before departing — this gate cannot be overridden.",
          gates: readiness.gates,
          missionProfile: readiness.missionProfile,
          reason: "mission_not_approved_no_override",
        },
        { status: 403 }
      );
    }
    const tripChecklistGate = readiness.gates.find(
      (g) => g.id === "driver_checklist" && g.status !== "satisfied"
    );
    if (tripChecklistGate) {
      return NextResponse.json(
        {
          error:
            "Complete the departing checklist linked to this trip before departure. This gate cannot be overridden.",
          gates: readiness.gates,
          missionProfile: readiness.missionProfile,
          reason: "trip_checklist_required_no_override",
        },
        { status: 400 }
      );
    }
    // An expired B permit is policy-hard: the vehicle may not legally travel.
    const expiredPermitGate = readiness.gates.find(
      (g) => g.id === "b_permit_expired" && g.status !== "satisfied"
    );
    if (expiredPermitGate) {
      return NextResponse.json(
        {
          error: `${expiredPermitGate.detail} This gate cannot be overridden.`,
          gates: readiness.gates,
          missionProfile: readiness.missionProfile,
          reason: "b_permit_expired_no_override",
        },
        { status: 400 }
      );
    }
    // mission_lifecycle and mission (not-found) gates are also policy-hard.
    const missionBlocked = String(readiness.missionBlockedReason || "");
    if (missionBlocked) {
      return NextResponse.json(
        {
          error:
            missionBlocked === "not_found"
              ? "Mission not found for this organization. Dispatch must log a mission before departure."
              : missionBlocked === "no_reserved_vehicle"
                ? "Fleet must allocate a physical vehicle to this trip before the checklist and departure steps."
                : missionBlocked === "vehicle_mismatch"
                  ? "The trip vehicle does not match Fleet's mission allocation. Correct the allocation before departure."
              : `Mission lifecycle is ${missionBlocked}. Only active missions can deploy — this gate cannot be overridden.`,
          gates: readiness.gates,
          missionProfile: readiness.missionProfile,
          reason: `mission_${missionBlocked}_no_override`,
        },
        { status: 403 }
      );
    }

    if (overrideReason.length === 0) {
      return NextResponse.json(
        {
          error:
            "Trip readiness requirements are not met at departure time. Provide an override reason (an approver can bypass).",
          gates: readiness.gates,
          missionProfile: readiness.missionProfile,
          reason: "readiness_blocked",
        },
        { status: 400 }
      );
    }
    if (!(await canOverridePrerequisite(db, organizationId, user.email, user.role))) {
      return NextResponse.json(
        {
          error:
            "You do not have permission to override the trip readiness gate at departure. Ask a fleet manager or PR-credentialed approver.",
          gates: readiness.gates,
          missionProfile: readiness.missionProfile,
          reason: "no_override_permission",
        },
        { status: 403 }
      );
    }
    if (overrideReason.length < 8) {
      return NextResponse.json(
        {
          error: "Provide a longer override reason (at least 8 characters) so this bypass is auditable.",
          gates: readiness.gates,
          reason: "override_reason_too_short",
        },
        { status: 400 }
      );
    }
    overrideApplied = true;
  }

  const actualOdoRaw = body.actualOdoStart;
  const actualOdoStart =
    actualOdoRaw === undefined || actualOdoRaw === null || actualOdoRaw === ""
      ? null
      : Number(actualOdoRaw);
  const useActualOdo =
    actualOdoStart !== null && Number.isFinite(actualOdoStart) && actualOdoStart >= 0;

  // Tracker cross-check against the planned departure date.
  let discrepancy: ReturnType<typeof evaluateTrackerDepartureDiscrepancy> | null = null;
  if (plannedDepartureDate) {
    discrepancy = evaluateTrackerDepartureDiscrepancy(db, {
      vehicleId,
      plannedDepartureDate,
    });
  }

  const setClauses = [
    "departed_at = ?",
    "departure_confirmed_by_id = ?",
    "departure_confirmed_by_name = ?",
    "departure_discrepancy = ?",
    "updated_at = ?",
  ];
  const setValues: unknown[] = [
    departedAt,
    user.id,
    user.name || user.email,
    discrepancy ? JSON.stringify(discrepancy) : null,
    now, // updated_at always uses actual time
  ];
  if (useActualOdo) {
    setClauses.push("odo_start = ?");
    setValues.push(actualOdoStart);
  }
  setValues.push(id);

  const vehicleBefore = db.prepare("SELECT status FROM vehicles WHERE id = ?").get(vehicleId) as
    | { status: string }
    | undefined;
  const destination = String(trip.destination || "");

  const tx = db.transaction(() => {
    db.prepare(`UPDATE trips SET ${setClauses.join(", ")} WHERE id = ?`).run(...setValues);

    db.prepare(
      "UPDATE vehicles SET current_location = ?, status = 'deployed', updated_at = ? WHERE id = ?"
    ).run(destination, now, vehicleId);
    db.prepare(
      `INSERT INTO status_log (entity_type, entity_id, old_status, new_status, changed_by, changed_at, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "vehicle",
      vehicleId,
      vehicleBefore?.status || "operational",
      "deployed",
      user.name || user.email,
      now,
      overrideApplied ? `departure override: ${overrideReason}` : ""
    );

    db.prepare(
      `INSERT INTO status_log (entity_type, entity_id, old_status, new_status, changed_by, changed_at, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "trip",
      id,
      "planned",
      "departed",
      user.name || user.email,
      now,
      overrideApplied ? `override: ${overrideReason}` : isBackdated ? `backdated to ${departedAt}` : ""
    );
  });
  tx();

  if (overrideApplied) {
    recordMutation(db, {
      entityType: "trip",
      entityId: id,
      organizationId,
      action: "prerequisite_override",
      actor: actorFrom(user),
      after: {
        vehicleId,
        missionId,
        departedAt,
        backdated: isBackdated,
        gatesBypassed: readiness.gates
          .filter((g) => g.status !== "satisfied")
          .map((g) => ({ id: g.id, label: g.label, detail: g.detail })),
        discrepancy: discrepancy
          ? { discrepancy: discrepancy.discrepancy, detail: discrepancy.detail }
          : null,
      },
      reason: overrideReason,
    });
  } else if (isBackdated) {
    recordMutation(db, {
      entityType: "trip",
      entityId: id,
      organizationId,
      action: "backdate_departure",
      actor: actorFrom(user),
      after: {
        vehicleId,
        missionId,
        departedAt,
        actualOdoStart: useActualOdo ? actualOdoStart : undefined,
        discrepancy: discrepancy
          ? { discrepancy: discrepancy.discrepancy, firstMovedAt: discrepancy.firstMovedAt }
          : null,
      },
    });
  } else {
    recordMutation(db, {
      entityType: "trip",
      entityId: id,
      organizationId,
      action: "update",
      actor: actorFrom(user),
      after: {
        vehicleId,
        missionId,
        departedAt,
        actualOdoStart: useActualOdo ? actualOdoStart : undefined,
        discrepancy: discrepancy
          ? { discrepancy: discrepancy.discrepancy, firstMovedAt: discrepancy.firstMovedAt }
          : null,
      },
    });
  }

  const updated = db
    .prepare(
      `SELECT t.*, v.code as vehicle_code, v.make as vehicle_make, v.model as vehicle_model
       FROM trips t LEFT JOIN vehicles v ON t.vehicle_id = v.id
       WHERE t.id = ?`
    )
    .get(id);

  return NextResponse.json({
    ...(updated as Record<string, unknown>),
    departureDiscrepancy: discrepancy,
  });
}
