import { hasOpenTrip, missionDecisionBlock, missionStepBlock } from "@/lib/mission-decision-rules";
import { resolveIdParam } from "@/lib/human-ref";
import { submitWithMissionDuplicateReview } from "@/lib/mission-submission-review";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import {
  canApproveMissionRequests,
  canArbitrateMissionCapacity,
} from "@/lib/vehicle-check-approvers";
import { recordMutation, actorFrom } from "@/lib/record-mutation-log";
import { notifyMissionApproversOfSubmission } from "@/lib/mission-approval-notify";
import { canEditPrivateDraft, canViewPrivateDraft } from "@/lib/fleet-roles";
import { isFleetManagementForOrg } from "@/lib/fleet-lead-scope";
import {
  normalizeRouteStops,
  normalizeTripShape,
  rebuildStoredStopsForRouteChange,
  routeStopsEqual,
  validateRoutePlan,
} from "@/lib/trip-route";
import { recomputeMissionFuel } from "@/lib/fuel-estimate";
import { departureDateKey, openShortfall } from "@/lib/capacity-shortfall";
import { normalizeFuelDisposition } from "@/lib/fuel-calculator";
import { snapshotMissionFuelApprovalBaseline } from "@/lib/mission-fuel-approval";
import { findSimilarActiveMissions } from "@/lib/mission-duplicates";
import { UNCLOSED_ARCHIVED_STATUS } from "@/lib/unclosed-archive";
import { restoreUnclosed } from "@/lib/unclosed-actions";

const MATERIAL_FIELD_PAIRS: ReadonlyArray<[keyof Record<string, unknown>, string]> = [
  ["departure_date", "departureDate"],
  ["return_date", "returnDate"],
  ["destination", "destination"],
  ["departure_location", "departureLocation"],
  ["assets_being_moved", "assetsBeingMoved"],
  ["linked_manifest_ids", "linkedManifestIds"],
  ["mission_profile", "missionProfile"],
  ["trip_shape", "tripShape"],
  ["required_vehicle_class", "requiredVehicleClass"],
  ["mission_type", "missionType"],
  ["passengers", "passengers"],
  ["crew_size", "crewSize"],
  ["loadout_summary", "loadoutSummary"],
];

function missionAuditSubset(r: Record<string, unknown>): Record<string, unknown> {
  return {
    title: r.title,
    destination: r.destination,
    departure_location: r.departure_location,
    departure_date: r.departure_date,
    return_date: r.return_date,
    approval_status: r.approval_status,
    lifecycle_status: r.lifecycle_status,
    mission_profile: r.mission_profile,
    trip_shape: r.trip_shape,
    status: r.status,
    required_vehicle_class: r.required_vehicle_class,
  };
}

type DbMissionStop = {
  id: string;
  mission_id: string;
  stop_order: number;
  location: string;
  load_out: string;
  load_in: string;
  notes: string;
};

function getMissionStops(db: ReturnType<typeof getDb>, missionId: string): DbMissionStop[] {
  return db
    .prepare(
      `SELECT id, mission_id, stop_order, location, load_out, load_in, notes
       FROM mission_stops
       WHERE mission_id = ?
       ORDER BY stop_order`
    )
    .all(missionId) as DbMissionStop[];
}

function materialMissionFieldsChanged(
  before: Record<string, unknown>,
  body: Record<string, unknown>
): boolean {
  for (const [dbKey, jsKey] of MATERIAL_FIELD_PAIRS) {
    if (body[jsKey] === undefined) continue;
    const oldV = String(before[dbKey] ?? "").trim();
    const newV = String(body[jsKey] ?? "").trim();
    if (oldV !== newV) return true;
  }
  return false;
}

function mapMissionApprovalToHrStatus(approvalStatus: string): string {
  const normalized = approvalStatus.toLowerCase();
  if (normalized === "approved") return "Approved";
  if (normalized === "rejected") return "Rejected";
  if (normalized === "revision_requested") return "Revise and Resubmit";
  if (normalized === "pending") return "Resubmitted";
  return "Submitted";
}

async function syncMissionDecisionToHr(args: {
  hrRequestId: string;
  status: string;
  remarks?: string;
  actionAtIso: string;
  missionId: string;
}): Promise<void> {
  const base = (process.env.HR_API_BASE_URL || "").replace(/\/$/, "");
  const key = process.env.HR_API_KEY || "";
  if (!base || !key || !args.hrRequestId) {
    return;
  }
  const endpoint = `${base}/api/per-diem/requests/${encodeURIComponent(args.hrRequestId)}/status-sync`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": key,
    },
    body: JSON.stringify({
      status: args.status,
      remarks: args.remarks || "",
      action_at: args.actionAtIso,
      source: "fleet_hub",
      fleet_mission_id: args.missionId,
    }),
  });
  if (!res.ok && res.status !== 409) {
    const text = await res.text();
    console.error("[api/missions PATCH] failed to sync decision to HR", {
      hrRequestId: args.hrRequestId,
      status: args.status,
      httpStatus: res.status,
      body: text.slice(0, 300),
    });
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const user = await getVerifiedFleetUser(request);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id: rawId } = await params;
  const db = getDb();
  const id = resolveIdParam(db, "M", rawId);
  const row = db.prepare("SELECT * FROM missions WHERE id = ?").get(id);
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const approval = String((row as Record<string, unknown>).approval_status || "").toLowerCase();
  if (approval === "draft") {
    const canView = canViewPrivateDraft({
      role: user.role,
      department: user.department,
      isCreator: String((row as Record<string, unknown>).created_by_id || "") === user.id,
    });
    if (!canView) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const stops = getMissionStops(db, id);
  return NextResponse.json({ ...(row as Record<string, unknown>), stops, stop_count: stops.length });
}

/**
 * PATCH /api/missions/[id]
 * - action approve | reject | revise (approvers)
 * - action submit (draft -> pending)
 * - action resubmit (mission creator after revision feedback)
 * - action defer | cancel_capacity | reactivate (management arbitration — fleet_lead excluded)
 * - field updates (creator when pending, or fleet management; material edits on approved mission reopen approval)
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const { id: rawId } = await params;
  const user = await getVerifiedFleetUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const id = resolveIdParam(getDb(), "M", rawId);

  const body = await request.json();
  const db = getDb();
  const row = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const orgId = String(row.organization_id ?? "");
  const action = String(body.action || "").toLowerCase();
  const now = new Date().toISOString();
  const existingStops = getMissionStops(db, id);

  if (action === "approve" || action === "reject" || action === "revise") {
    if (!(await canApproveMissionRequests(db, orgId, user.email, user.role))) {
      return NextResponse.json(
        { error: "Only PR-credentialed approvers or fleet management can approve missions." },
        { status: 403 }
      );
    }
    // Re-read after the permission lookup: the mission may have been withdrawn meanwhile.
    const current = db.prepare("SELECT approval_status, lifecycle_status FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
    const blocked = missionDecisionBlock(current);
    if (blocked) return NextResponse.json({ error: blocked, reason: "mission_closed" }, { status: 409 });
    const beforeSnap = missionAuditSubset(row);
    if (action === "approve") {
      db.prepare(
        `UPDATE missions SET approval_status = 'approved', approved_by_id = ?, approved_by_name = ?,
         approved_at = ?, rejection_reason = '', updated_at = ? WHERE id = ?`
      ).run(user.id, user.name || user.email, now, now, id);
      snapshotMissionFuelApprovalBaseline(db, id);
    } else if (action === "reject") {
      const reason = String(body.rejectionReason || "").trim() || "Rejected";
      db.prepare(
        `UPDATE missions SET approval_status = 'rejected', approved_by_id = ?, approved_by_name = ?,
         approved_at = ?, rejection_reason = ?, updated_at = ? WHERE id = ?`
      ).run(user.id, user.name || user.email, now, reason, now, id);
    } else {
      const reason = String(body.revisionReason || "").trim();
      if (reason.length < 8) {
        return NextResponse.json(
          { error: "Provide clear revision feedback (at least 8 characters)." },
          { status: 400 }
        );
      }
      db.prepare(
        `UPDATE missions SET approval_status = 'revision_requested', approved_by_id = ?, approved_by_name = ?,
         approved_at = ?, rejection_reason = ?, updated_at = ? WHERE id = ?`
      ).run(user.id, user.name || user.email, now, reason, now, id);
    }
    const updated = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
    recordMutation(db, {
      entityType: "mission",
      entityId: id,
      organizationId: orgId,
      action: action === "approve" ? "approve" : action === "reject" ? "reject" : "update",
      actor: actorFrom(user),
      before: beforeSnap,
      after: missionAuditSubset(updated),
      reason:
        action === "reject"
          ? String(body.rejectionReason || "").trim()
          : action === "revise"
            ? String(body.revisionReason || "").trim()
            : "",
    });
    const hrRequestId = String(updated.hr_request_id || "").trim();
    if (hrRequestId) {
      await syncMissionDecisionToHr({
        hrRequestId,
        missionId: id,
        status: mapMissionApprovalToHrStatus(String(updated.approval_status || "")),
        remarks:
          action === "reject"
            ? String(body.rejectionReason || "").trim()
            : action === "revise"
              ? String(body.revisionReason || "").trim()
              : "",
        actionAtIso: now,
      });
    }
    return NextResponse.json(updated);
  }

  if (action === "submit") {
    const currentApproval = String(row.approval_status || "").toLowerCase();
    if (currentApproval !== "draft") {
      return NextResponse.json({ error: "Only draft missions can be submitted." }, { status: 400 });
    }
    const canSubmit = canEditPrivateDraft({
      role: user.role,
      department: user.department,
      isCreator: String(row.created_by_id || "") === user.id,
    });
    if (!canSubmit && user.role !== "superadmin") {
      return NextResponse.json({ error: "Not allowed to submit this draft mission." }, { status: 403 });
    }
    const beforeSnap = missionAuditSubset(row);
    const review = submitWithMissionDuplicateReview(db, {
      organizationId: orgId, createdById: String(row.created_by_id || ""),
      title: String(row.title || ""), destination: String(row.destination || ""),
      departureLocation: String(row.departure_location || "HQ"),
      departureDate: String(row.departure_date || ""), returnDate: String(row.return_date || ""),
      excludeMissionId: id,
    }, body.duplicateReview, actorFrom(user), () => {
      db.prepare(
        `UPDATE missions
         SET approval_status = 'pending', approved_by_id = '', approved_by_name = '',
             approved_at = NULL, rejection_reason = '', stale_approval_warned_at = '', updated_at = ?
         WHERE id = ?`
      ).run(now, id);
      return id;
    });
    if (!review.ok) return NextResponse.json(review.review, { status: 409 });
    const updated = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
    recordMutation(db, {
      entityType: "mission",
      entityId: id,
      organizationId: orgId,
      action: "update",
      actor: actorFrom(user),
      before: beforeSnap,
      after: missionAuditSubset(updated),
      reason: review.separateReason ? `Separate mission: ${review.separateReason}` : "draft_submitted_for_approval",
    });
    await notifyMissionApproversOfSubmission(db, id, "submit");
    return NextResponse.json(updated);
  }

  if (action === "withdraw" || action === "cancel") {
    const isCreator = String(row.created_by_id || "") === user.id;
    const currentApproval = String(row.approval_status || "").toLowerCase();
    if (!isCreator && user.role !== "superadmin") {
      return NextResponse.json(
        { error: "Only the mission requestor may withdraw this mission." },
        { status: 403 }
      );
    }
    if (currentApproval !== "pending" && currentApproval !== "revision_requested") {
      return NextResponse.json(
        { error: "Only missions awaiting approval can be withdrawn." },
        { status: 400 }
      );
    }
    const blocked = missionStepBlock(row, "withdraw");
    if (blocked) return NextResponse.json({ error: blocked, reason: "mission_state" }, { status: 409 });
    if (String(row.trip_id || "").trim()) {
      return NextResponse.json(
        { error: "This mission already has an operational trip and cannot be withdrawn." },
        { status: 409 }
      );
    }
    const reason = String(body.withdrawReason || body.reason || "").trim().slice(0, 500);
    const beforeSnap = missionAuditSubset(row);
    db.prepare(
      `UPDATE missions SET approval_status = 'cancelled', lifecycle_status = 'withdrawn',
       rejection_reason = ?, updated_at = ? WHERE id = ?`
    ).run(reason || "Withdrawn by requestor", now, id);
    const updated = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
    recordMutation(db, {
      entityType: "mission",
      entityId: id,
      organizationId: orgId,
      action: "update",
      actor: actorFrom(user),
      before: beforeSnap,
      after: missionAuditSubset(updated),
      reason: "requestor_withdraw",
    });
    return NextResponse.json(updated);
  }

  if (action === "resubmit") {
    const isCreator = String(row.created_by_id || "") === user.id;
    const currentApproval = String(row.approval_status || "").toLowerCase();
    if (!isCreator && user.role !== "superadmin") {
      return NextResponse.json(
        { error: "Only the mission requestor may resubmit for approval." },
        { status: 403 }
      );
    }
    if (currentApproval !== "revision_requested") {
      return NextResponse.json(
        { error: "Only missions marked 'revision requested' can be resubmitted." },
        { status: 400 }
      );
    }
    const blocked = missionStepBlock(row, "resubmit");
    if (blocked) return NextResponse.json({ error: blocked, reason: "mission_state" }, { status: 409 });
    const beforeSnap = missionAuditSubset(row);
    const review = submitWithMissionDuplicateReview(db, {
      organizationId: orgId, createdById: String(row.created_by_id || ""),
      title: String(row.title || ""), destination: String(row.destination || ""),
      departureLocation: String(row.departure_location || "HQ"),
      departureDate: String(row.departure_date || ""), returnDate: String(row.return_date || ""),
      excludeMissionId: id,
    }, body.duplicateReview, actorFrom(user), () => {
      db.prepare(
        `UPDATE missions SET approval_status = 'pending', approved_by_id = '', approved_by_name = '',
         approved_at = NULL, rejection_reason = '', stale_approval_warned_at = '', updated_at = ? WHERE id = ?`
      ).run(now, id);
      return id;
    });
    if (!review.ok) return NextResponse.json(review.review, { status: 409 });
    const updated = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
    recordMutation(db, {
      entityType: "mission",
      entityId: id,
      organizationId: orgId,
      action: "update",
      actor: actorFrom(user),
      before: beforeSnap,
      after: missionAuditSubset(updated),
      reason: review.separateReason ? `Separate mission: ${review.separateReason}` : "resubmitted_for_approval",
    });
    await notifyMissionApproversOfSubmission(db, id, "resubmit");
    const hrRequestId = String(updated.hr_request_id || "").trim();
    if (hrRequestId) {
      await syncMissionDecisionToHr({
        hrRequestId,
        missionId: id,
        status: "Resubmitted",
        remarks: "resubmitted_for_approval",
        actionAtIso: now,
      });
    }
    return NextResponse.json(updated);
  }

  if (action === "reactivate" && String(row.lifecycle_status || "").toLowerCase() === UNCLOSED_ARCHIVED_STATUS) {
    // Auto-archived because never closed out: fleet management (or the capacity-arbitration cohort) restores it.
    const allowed =
      isFleetManagementForOrg(db, orgId, user) ||
      (await canArbitrateMissionCapacity(db, orgId, user.email, user.role));
    if (!allowed) {
      return NextResponse.json(
        { error: "Only fleet management may reactivate a mission that was archived because it was never closed out." },
        { status: 403 }
      );
    }
    const why = String(body.reason || "").trim();
    if (why.length < 4) {
      return NextResponse.json({ error: "Provide a reason (at least 4 characters)." }, { status: 400 });
    }
    const restored = restoreUnclosed(db, "mission", id, now, actorFrom(user), why);
    if (!restored.restored) {
      return NextResponse.json({ error: "This mission is no longer archived." }, { status: 409 });
    }
    // Same entry the other reactivations write: it also restarts the approved-but-no-trip clock.
    recordMutation(db, {
      entityType: "mission",
      entityId: id,
      organizationId: orgId,
      action: "mission_lifecycle",
      actor: actorFrom(user),
      after: { subAction: "reactivate", reason: why, from: UNCLOSED_ARCHIVED_STATUS, alsoRestored: restored.alsoRestored },
    });
    return NextResponse.json(db.prepare("SELECT * FROM missions WHERE id = ?").get(id));
  }

  if (action === "defer" || action === "cancel_capacity" || action === "reactivate") {
    if (!(await canArbitrateMissionCapacity(db, orgId, user.email, user.role))) {
      return NextResponse.json(
        { error: "Only management (not fleet lead alone) may defer or cancel missions for capacity." },
        { status: 403 }
      );
    }
    const reason = String(body.reason || "").trim();
    if (reason.length < 4) {
      return NextResponse.json({ error: "Provide a reason (at least 4 characters)." }, { status: 400 });
    }
    if (action === "defer" || action === "cancel_capacity") {
      const departure = departureDateKey(row.departure_date);
      if (!openShortfall(db, orgId, departure)) {
        return NextResponse.json(
          { error: "Fleet has not reported a vehicle shortage for this departure date." },
          { status: 409 }
        );
      }
    }
    // Re-read after the permission lookup: the mission may have changed meanwhile.
    const live = db.prepare("SELECT approval_status, lifecycle_status, trip_id FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
    const blocked = missionStepBlock(live, action);
    if (blocked) return NextResponse.json({ error: blocked, reason: "mission_state" }, { status: 409 });
    if (action !== "reactivate" && hasOpenTrip(db, live.trip_id)) {
      return NextResponse.json({ error: "This mission already has an active trip." }, { status: 409 });
    }
    if (action === "defer") {
      db.prepare(
        `UPDATE missions SET lifecycle_status = 'deferred', rejection_reason = ?, updated_at = ? WHERE id = ?`
      ).run(reason, now, id);
    } else if (action === "cancel_capacity") {
      db.prepare(
        `UPDATE missions SET lifecycle_status = 'capacity_cancelled', rejection_reason = ?, updated_at = ? WHERE id = ?`
      ).run(reason, now, id);
    } else {
      db.prepare(
        `UPDATE missions SET lifecycle_status = 'active', updated_at = ? WHERE id = ?`
      ).run(now, id);
    }
    recordMutation(db, {
      entityType: "mission",
      entityId: id,
      organizationId: orgId,
      action: "mission_lifecycle",
      actor: actorFrom(user),
      after: { subAction: action, reason },
    });
    const updated = db.prepare("SELECT * FROM missions WHERE id = ?").get(id);
    return NextResponse.json(updated);
  }

  if (action === "set_fuel_disposition") {
    // canActOnMissionFuel, with fleet_lead limited to its own organization.
    if (String(row.created_by_id || "") !== user.id && !isFleetManagementForOrg(db, orgId, user)) {
      return NextResponse.json(
        { error: "Only the mission creator or fleet management can change how fuel is funded." },
        { status: 403 }
      );
    }
    const disposition = normalizeFuelDisposition(body.fuelDisposition);
    db.prepare("UPDATE missions SET fuel_disposition = ?, updated_at = ? WHERE id = ?").run(disposition, now, id);
    recordMutation(db, {
      entityType: "mission",
      entityId: id,
      organizationId: orgId,
      action: "update",
      actor: actorFrom(user),
      before: { fuel_disposition: row.fuel_disposition ?? "" },
      after: { fuel_disposition: disposition },
      reason: "fuel_disposition",
    });
    const updated = db.prepare("SELECT * FROM missions WHERE id = ?").get(id);
    return NextResponse.json(updated);
  }

  // Field updates
  const isCreator = String(row.created_by_id || "") === user.id;
  const canDraftEdit = canEditPrivateDraft({
    role: user.role,
    department: user.department,
    isCreator,
  });
  const currentApproval = String(row.approval_status || "").toLowerCase();
  const editableApproval =
    currentApproval === "draft" ||
    currentApproval === "pending" ||
    currentApproval === "revision_requested";
  if (!editableApproval) {
    return NextResponse.json(
      {
        error:
          "This mission can no longer be edited here. Approved missions need fleet/management actions; withdrawn or rejected missions are read-only.",
      },
      { status: 400 }
    );
  }
  const canEditFields =
    currentApproval === "draft"
      ? canDraftEdit
      : (currentApproval === "pending" || currentApproval === "revision_requested") &&
        (isCreator || user.role === "superadmin");

  if (!canEditFields) {
    return NextResponse.json({ error: "Not allowed to edit this mission." }, { status: 403 });
  }
  if (String(row.trip_id || "").trim() && currentApproval !== "draft") {
    return NextResponse.json(
      { error: "This mission already has an operational trip and cannot be changed." },
      { status: 409 }
    );
  }
  const editBlocked = missionStepBlock(row, "edit");
  if (editBlocked) return NextResponse.json({ error: editBlocked, reason: "mission_state" }, { status: 409 });
  const material = materialMissionFieldsChanged(row, body as Record<string, unknown>);
  if (currentApproval === "pending" && material) {
    const nextDest = String(body.destination ?? row.destination ?? "").trim();
    const nextDep = String(body.departureDate ?? row.departure_date ?? "").trim();
    const nextRet = String(body.returnDate ?? row.return_date ?? "").trim();
    const similar = findSimilarActiveMissions(db, {
      organizationId: orgId,
      createdById: String(row.created_by_id || ""),
      destination: nextDest,
      departureDate: nextDep,
      returnDate: nextRet,
      excludeMissionId: id,
    });
    const alreadyMatched = new Set(findSimilarActiveMissions(db, {
      organizationId: orgId,
      createdById: String(row.created_by_id || ""),
      destination: String(row.destination || ""),
      departureDate: String(row.departure_date || ""),
      returnDate: String(row.return_date || ""),
      excludeMissionId: id,
    }).map((r) => r.id));
    const newlySimilar = similar.filter((r) => !alreadyMatched.has(r.id));
    if (newlySimilar.length > 0) {
      return NextResponse.json(
        {
          code: "similar_mission_exists",
          error: "These changes overlap another active mission you filed. Review it under My requests.",
          missions: newlySimilar,
        },
        { status: 409 }
      );
    }
  }
  // When the destination, origin or trip shape changes and no new stop list is sent,
  // re-shape the stored stops so the old destination / return leg is not read as a stop.
  let stopsForInsert: unknown[] = Array.isArray(body.stops) ? body.stops : [];
  let incomingStops = body.stops !== undefined ? normalizeRouteStops(body.stops) : null;
  if (body.stops === undefined) {
    const prevDestination = String(row.destination ?? "").trim();
    const prevOrigin = String(row.departure_location ?? "").trim() || "HQ";
    const nextDestinationRaw = String(body.destination ?? row.destination ?? "").trim();
    const nextOrigin = String(body.departureLocation ?? row.departure_location ?? "").trim() || "HQ";
    const prevShape = normalizeTripShape(row.trip_shape);
    const nextShape = normalizeTripShape(body.tripShape ?? row.trip_shape);
    const routeShapeChanging =
      nextDestinationRaw.toLowerCase() !== prevDestination.toLowerCase() ||
      nextOrigin.toLowerCase() !== prevOrigin.toLowerCase() ||
      nextShape !== prevShape;
    if (routeShapeChanging && nextDestinationRaw) {
      const storedRows = db
        .prepare(
          "SELECT location, load_out, load_in, notes, lat, lng FROM mission_stops WHERE mission_id = ? ORDER BY stop_order"
        )
        .all(id) as Array<{
        location: string;
        load_out: string | null;
        load_in: string | null;
        notes: string | null;
        lat: number | null;
        lng: number | null;
      }>;
      const rebuilt = rebuildStoredStopsForRouteChange({
        tripShape: nextShape,
        originLabel: nextOrigin,
        destination: nextDestinationRaw,
        previousDestination: prevDestination,
        previousOriginLabel: prevOrigin,
        stored: storedRows.map((r) => ({
          location: String(r.location || ""),
          loadOut: String(r.load_out || ""),
          loadIn: String(r.load_in || ""),
          notes: String(r.notes || ""),
          lat: r.lat,
          lng: r.lng,
        })),
      });
      stopsForInsert = rebuilt;
      incomingStops = normalizeRouteStops(rebuilt);
    }
  }
  const existingStopShape = existingStops.map((s) => ({
    location: String(s.location || "").trim(),
    loadOut: String(s.load_out || "").trim(),
    loadIn: String(s.load_in || "").trim(),
    notes: String(s.notes || "").trim(),
  }));
  const stopPlanChanged =
    incomingStops !== null &&
    !routeStopsEqual(existingStopShape, incomingStops);
  const fields: string[] = [];
  const values: unknown[] = [];

  const map: Record<string, string> = {
    title: "title",
    destination: "destination",
    departureLocation: "departure_location",
    assetsBeingMoved: "assets_being_moved",
    linkedManifestIds: "linked_manifest_ids",
    departureDate: "departure_date",
    returnDate: "return_date",
    missionType: "mission_type",
    passengers: "passengers",
    crewSize: "crew_size",
    personnelManifest: "personnel_manifest",
    loadoutSummary: "loadout_summary",
    notes: "notes",
    missionProfile: "mission_profile",
    tripShape: "trip_shape",
    requiredVehicleClass: "required_vehicle_class",
    rrStatus: "rr_status",
    transportMode: "transport_mode",
    publicTransportJustification: "public_transport_justification",
  };

  for (const [js, col] of Object.entries(map)) {
    if (body[js] !== undefined) {
      let v = body[js];
      if (js === "missionProfile") {
        v = String(v).toLowerCase() === "field" ? "field" : "local";
      }
      if (js === "assetsBeingMoved") {
        v = v ? 1 : 0;
      }
      if (js === "linkedManifestIds") {
        v = JSON.stringify(Array.isArray(v) ? v.filter((s: unknown): s is string => typeof s === "string") : []);
      }
      if (js === "tripShape") {
        v = normalizeTripShape(v);
      }
      if (js === "rrStatus") {
        const r = String(v).toLowerCase();
        v = r === "pending" || r === "approved" ? r : "na";
      }
      if (js === "transportMode") {
        const raw = String(v ?? "company_vehicle").toLowerCase();
        const next: string =
          raw === "public_transport" || raw === "third_party" || raw === "personal_vehicle"
            ? raw
            : "company_vehicle";
        v = next;
        // If switching to a non-company mode, clear required_vehicle_class.
        // Justification must be present (validated below).
        if (next !== "company_vehicle") {
          const existingJust = String(
            (row as Record<string, unknown>)?.public_transport_justification ?? "",
          ).trim();
          const incomingJust = String(body.publicTransportJustification ?? "").trim();
          if (existingJust.length < 20 && incomingJust.length < 20) {
            return NextResponse.json(
              {
                error:
                  "Non-company-vehicle missions (public transport, third-party, personal vehicle) require a justification of at least 20 characters.",
                field: "publicTransportJustification",
              },
              { status: 400 },
            );
          }
          // Force required_vehicle_class to '' in the same PATCH.
          fields.push("required_vehicle_class = ?");
          values.push("");
        }
      }
      if (js === "publicTransportJustification") {
        v = String(v ?? "").trim().slice(0, 1000);
      }
      if (js === "crewSize") {
        const n = parseInt(String(v ?? ""), 10);
        if (!Number.isFinite(n) || n < 1) {
          return NextResponse.json(
            { error: "Crew size must be a whole number of at least 1." },
            { status: 400 }
          );
        }
        v = n;
      }
      if (js === "personnelManifest") {
        const arr = Array.isArray(v) ? v : [];
        v = JSON.stringify(
          arr
            .filter((p) => p && typeof p === "object")
            .map((p) => {
              const rawMode = String((p as Record<string, unknown>).travel_mode ?? "on_vehicle").toLowerCase();
              const travelMode =
                rawMode === "straggler_public_transport" ? "straggler_public_transport" : "on_vehicle";
              const notesRaw = (p as Record<string, unknown>).notes;
              const notes =
                typeof notesRaw === "string" ? notesRaw.trim().slice(0, 200) : "";
              return {
                employee_id: String((p as Record<string, unknown>).employee_id || ""),
                name: String((p as Record<string, unknown>).name || ""),
                department: (p as Record<string, unknown>).department ?? null,
                country: (p as Record<string, unknown>).country ?? null,
                travel_mode: travelMode,
                ...(notes ? { notes } : {}),
              };
            })
        );
      }
      fields.push(`${col} = ?`);
      values.push(v);
    }
  }

  if (fields.length === 0) {
    if (!stopPlanChanged) {
      return NextResponse.json({ error: "No updatable fields supplied." }, { status: 400 });
    }
  }

  const nextTripShape = normalizeTripShape(body.tripShape ?? row.trip_shape);
  const nextDestination = String(body.destination ?? row.destination ?? "").trim();
  const nextStops = incomingStops ?? existingStopShape;
  const routeValidationError = validateRoutePlan({
    tripShape: nextTripShape,
    destination: nextDestination,
    stops: nextStops,
  });
  if (routeValidationError) {
    return NextResponse.json({ error: routeValidationError }, { status: 400 });
  }

  fields.push("updated_at = ?");
  values.push(now);
  values.push(id);

  const tx = db.transaction(() => {
    if (fields.length > 0) {
      db.prepare(`UPDATE missions SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    }
    if (incomingStops !== null) {
      db.prepare("DELETE FROM mission_stops WHERE mission_id = ?").run(id);
      if (incomingStops.length > 0) {
        const insStop = db.prepare(`
          INSERT INTO mission_stops (
            id, mission_id, stop_order, location, load_out, load_in, notes, lat, lng, created_at, updated_at
          ) VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const rawStops = stopsForInsert;
        for (let i = 0; i < incomingStops.length; i += 1) {
          const stop = incomingStops[i];
          const raw = rawStops[i] as { lat?: unknown; lng?: unknown } | undefined;
          const lat = typeof raw?.lat === "number" && Number.isFinite(raw.lat) ? raw.lat : null;
          const lng = typeof raw?.lng === "number" && Number.isFinite(raw.lng) ? raw.lng : null;
          insStop.run(
            id,
            i + 1,
            stop.location,
            stop.loadOut,
            stop.loadIn,
            stop.notes,
            lat,
            lng,
            now,
            now
          );
        }
      }
    }
  });
  tx();

  const pendingMaterialChange =
    currentApproval === "pending" && (material || stopPlanChanged);
  if (pendingMaterialChange) {
    await notifyMissionApproversOfSubmission(db, id, "updated");
  }

  const routeOrClassChanged =
    stopPlanChanged ||
    ["destination", "departureLocation", "tripShape", "requiredVehicleClass", "transportMode"].some(
      (k) => body[k] !== undefined
    );
  if (routeOrClassChanged) {
    try {
      await recomputeMissionFuel(db, id);
    } catch (e) {
      console.error("[missions PATCH] fuel recompute", e);
    }
  }

  const updated = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
  const updatedStops = getMissionStops(db, id);
  recordMutation(db, {
    entityType: "mission",
    entityId: id,
    organizationId: orgId,
    action: "update",
    actor: actorFrom(user),
    before: missionAuditSubset(row),
    after: { ...missionAuditSubset(updated), stop_count: updatedStops.length },
  });

  return NextResponse.json({ ...updated, stops: updatedStops, stop_count: updatedStops.length });
}
