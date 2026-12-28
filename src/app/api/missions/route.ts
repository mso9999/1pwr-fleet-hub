import { NextRequest, NextResponse } from "next/server";
import {
  ensureMissionsRowShape,
  ensureMissionsTableAndVehicleRequestMissionId,
  ensureVehiclesCodeColumn,
  getDb,
} from "@/lib/db";
import { attachTripPermissionFacts } from "@/lib/trip-permissions-db";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { annotateUnclosed } from "@/lib/unclosed-annotate";
import { insertPlannedMission } from "@/lib/missions";
import { notifyMissionApproversOfSubmission } from "@/lib/mission-approval-notify";
import { recordMutation, actorFrom } from "@/lib/record-mutation-log";
import { canViewPrivateDraft } from "@/lib/fleet-roles";
import {
  normalizeRouteStops,
  normalizeTripShape,
  validateRoutePlan,
} from "@/lib/trip-route";
import { buildMissionFuelSnapshot, type MissionFuelSnapshot } from "@/lib/fuel-estimate";
import { normalizeFuelDisposition } from "@/lib/fuel-calculator";
import { submitWithMissionDuplicateReview } from "@/lib/mission-submission-review";
import { inferFuelCalculatorDerivedFromSnapshot } from "@/lib/mission-fuel-approval";

export const runtime = "nodejs";

type MissionListRow = Record<string, unknown> & {
  id: string;
};

function withMissionStops(
  db: ReturnType<typeof getDb>,
  rows: MissionListRow[]
): MissionListRow[] {
  if (rows.length === 0) return rows;
  const ids = rows.map((r) => String(r.id || ""));
  const placeholders = ids.map(() => "?").join(", ");
  const stopRows = db
    .prepare(
      `SELECT mission_id, stop_order, location, load_out, load_in, notes, lat, lng
       FROM mission_stops
       WHERE mission_id IN (${placeholders})
       ORDER BY mission_id, stop_order`
    )
    .all(...ids) as Array<{
    mission_id: string;
    stop_order: number;
    location: string;
    load_out: string;
    load_in: string;
    notes: string;
  }>;
  const byMission = new Map<string, typeof stopRows>();
  for (const s of stopRows) {
    const arr = byMission.get(s.mission_id) ?? [];
    arr.push(s);
    byMission.set(s.mission_id, arr);
  }
  const prByMission = new Map<string, Record<string, unknown>[]>();
  try {
    const prRows = db
      .prepare(
        `SELECT mission_id, pr_id, pr_number, pr_status, kind, amount, currency, requestor_name, pr_created_at, synced_at
         FROM mission_pr_links
         WHERE mission_id IN (${placeholders})
         ORDER BY pr_created_at`
      )
      .all(...ids) as Array<Record<string, unknown> & { mission_id: string }>;
    for (const p of prRows) {
      const arr = prByMission.get(p.mission_id) ?? [];
      arr.push(p);
      prByMission.set(p.mission_id, arr);
    }
  } catch (err) {
    console.error("[api/missions GET] mission_pr_links", err);
  }
  return rows.map((r) => {
    const stops = byMission.get(String(r.id || "")) ?? [];
    const prLinks = prByMission.get(String(r.id || "")) ?? [];
    return { ...r, stops, stop_count: stops.length, pr_links: prLinks };
  });
}

/** Needs close-out fields; a failure here must never break the mission list. */
function annotateUnclosedSafe(
  db: ReturnType<typeof getDb>,
  org: string,
  rows: MissionListRow[],
  user: Awaited<ReturnType<typeof getVerifiedFleetUser>>,
): unknown[] {
  try {
    return annotateUnclosed(db, org, rows, user);
  } catch (err) {
    console.error("[api/missions GET] unclosed annotation", err);
    return rows;
  }
}

/**
 * Planned missions (trip shells) — linked from vehicle requests before an operational trip checkout exists.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  let db: ReturnType<typeof getDb>;
  try {
    db = getDb();
  } catch (e) {
    console.error("[api/missions GET] getDb failed", e);
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }

  const org = request.nextUrl.searchParams.get("org") || "1pwr_lesotho";
  // Mission rows carry personnel manifests: every read requires a signed-in Fleet user.
  // Stale drafts are purged by POST /api/sync/cleanup-drafts (nightly), not on reads.
  const user = await getVerifiedFleetUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const status = request.nextUrl.searchParams.get("status") ?? "planned";
  const approvalStatus = request.nextUrl.searchParams.get("approvalStatus");
  const tripCheckoutEligible = request.nextUrl.searchParams.get("tripCheckoutEligible") === "true";
  const createdByMe = request.nextUrl.searchParams.get("createdByMe") === "true";

  // Display hint only (same match as PR #18's isTripDriver); check-in itself is authorised server-side.
  const viewerEmail = (user?.email || "").trim().toLowerCase();
  let sql = `
    SELECT m.id, m.ref, m.organization_id, m.title, m.destination, m.departure_location, m.departure_date, m.return_date, m.mission_type,
           m.passengers, m.crew_size, m.personnel_manifest, m.loadout_summary, m.notes, m.status, m.trip_id,
           m.approval_status, m.approved_by_name, m.approved_at, m.rejection_reason,
           m.mission_profile, m.trip_shape, m.required_vehicle_class, m.assigned_vehicle_id, m.transport_mode, m.rr_status,
           m.assigned_at, m.assigned_by_name, m.lifecycle_status,
           m.assets_being_moved, m.linked_manifest_ids,
           m.fuel_total_km, m.fuel_estimated_km, m.fuel_liters, m.fuel_cost, m.fuel_budget,
           m.fuel_currency, m.fuel_economy_l_per_100km, m.fuel_pump_price, m.fuel_safety_factor,
           m.fuel_disposition, m.fuel_calculator_derived, m.reapproval_required, m.fuel_reapproval_reason,
           m.fuel_pr_id, m.fuel_pr_number, m.fuel_pr_status, m.fuel_pr_error,
           m.approved_by_id,
           m.created_by_id, m.created_by_name, m.created_at, m.updated_at,
           v.code AS assigned_vehicle_code,
           t.checkout_at AS trip_checkout_at,
           (SELECT MAX(dvc.created_at)
              FROM driver_vehicle_checks dvc
             WHERE dvc.trip_id = t.id
               AND lower(dvc.direction) = 'departing') AS trip_checklist_at,
           t.departed_at AS trip_departed_at, t.checkin_at AS trip_checkin_at,
           t.destination AS trip_destination, t.departure_location AS trip_departure_location,
           t.driver_id AS trip_driver_id,
           ${viewerEmail ? "CASE WHEN t.id IS NOT NULL AND EXISTS (SELECT 1 FROM ehs_approved_drivers d WHERE d.id = t.driver_id AND lower(trim(d.email)) = ?) THEN 1 ELSE 0 END" : "0"} AS viewer_is_trip_driver
    FROM missions m
    LEFT JOIN vehicles v ON m.assigned_vehicle_id = v.id
    LEFT JOIN trips t ON m.trip_id = t.id
    WHERE m.organization_id = ?
  `;
  const params: string[] = viewerEmail ? [viewerEmail, org] : [org];

  if (status !== "all") {
    /** Must qualify: `vehicles` also has `status` — unqualified `status` errors with LEFT JOIN. */
    sql += " AND m.status = ?";
    params.push(status);
  }

  if (approvalStatus && approvalStatus !== "all") {
    sql += " AND lower(m.approval_status) = lower(?)";
    params.push(approvalStatus);
  }

  if (createdByMe) {
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    sql += " AND m.created_by_id = ?";
    params.push(user.id);
  }

  if (tripCheckoutEligible) {
    sql += ` AND lower(COALESCE(m.approval_status,'')) = 'approved'
             AND lower(COALESCE(m.lifecycle_status,'active')) = 'active'
             AND (
               m.trip_id IS NULL
               OR EXISTS (SELECT 1 FROM trips t WHERE t.id = m.trip_id AND t.checkin_at IS NOT NULL)
             )
    `;
  }

  sql += " ORDER BY m.departure_date DESC, m.created_at DESC LIMIT 200";

  /** Re-run DDL alignments if ensurePhase1Schema failed mid-flight on a prior request (common with SQLite). */
  function repairListSchema(): void {
    try {
      ensureMissionsTableAndVehicleRequestMissionId(db);
    } catch (err) {
      console.error("[api/missions GET] ensureMissionsTableAndVehicleRequestMissionId", err);
    }
    try {
      ensureMissionsRowShape(db);
      ensureVehiclesCodeColumn(db);
    } catch (err) {
      console.error("[api/missions GET] ensureMissionsRowShape / ensureVehiclesCodeColumn", err);
    }
  }

  const execList = () => db.prepare(sql).all(...params);

  try {
    const rows = attachTripPermissionFacts(db, withMissionStops(db, execList() as MissionListRow[]), user).filter((row) => {
      const approval = String(row.approval_status || "").toLowerCase();
      if (approval !== "draft") return true;
      if (!user) return false;
      return canViewPrivateDraft({
        role: user.role,
        department: user.department,
        isCreator: String(row.created_by_id || "") === user.id,
      });
    });
    return NextResponse.json(annotateUnclosedSafe(db, org, rows, user));
  } catch (e) {
    console.error("[api/missions GET] first attempt", { org, status, approvalStatus, tripCheckoutEligible, err: e });
    /** Schema drift / partial migrations only — fixed queries like `m.status` do not need this. */
    repairListSchema();
    try {
      const rows = attachTripPermissionFacts(db, withMissionStops(db, execList() as MissionListRow[]), user).filter((row) => {
        const approval = String(row.approval_status || "").toLowerCase();
        if (approval !== "draft") return true;
        if (!user) return false;
        return canViewPrivateDraft({
          role: user.role,
          department: user.department,
          isCreator: String(row.created_by_id || "") === user.id,
        });
      });
      return NextResponse.json(annotateUnclosedSafe(db, org, rows, user));
    } catch (e2) {
      const message = e2 instanceof Error ? e2.message : String(e2);
      console.error("[api/missions GET] after schema repair", {
        org,
        status,
        approvalStatus,
        tripCheckoutEligible,
        err: e2,
      });
      return NextResponse.json(
        {
          error: "Failed to load missions",
          /** Truncated SQLite/better-sqlite3 message — needed when production hides server logs from the browser. */
          detail: message.slice(0, 400),
        },
        { status: 500 }
      );
    }
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getVerifiedFleetUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = await request.json();
  const intent = String(body.action || body.intent || "submit").toLowerCase();
  const initialApprovalStatus = intent === "savedraft" || intent === "save_draft" || intent === "draft"
    ? "draft"
    : "pending";
  const organizationId = String(body.organizationId || "1pwr_lesotho");
  const db = getDb();
  const tripShape = normalizeTripShape(body.tripShape);
  const stops = normalizeRouteStops(body.stops);
  const destination = String(body.destination || "").trim();
  const routeValidationError = validateRoutePlan({ tripShape, destination, stops });
  if (routeValidationError) {
    return NextResponse.json({ error: routeValidationError }, { status: 400 });
  }

  // Enforce a numeric crew size — the mission is the canonical source of "how many people"
  // for downstream consumers (e.g. PR field-camp provisioning). Free-text passengers is
  // retained as optional names/notes only.
  const personnelManifestRaw = Array.isArray(body.personnelManifest) ? body.personnelManifest : [];
  const namedPeople = personnelManifestRaw.filter(
    (p: unknown): p is { employee_id: string; name: string; department?: string | null; country?: string | null; travel_mode?: string; notes?: string } => {
      if (!p || typeof p !== "object") return false;
      const row = p as { employee_id?: string; name?: string };
      return Boolean(String(row.employee_id || "").trim() && String(row.name || "").trim());
    }
  );
  if (namedPeople.length < 1) {
    return NextResponse.json(
      {
        error:
          "Select at least one person from the HR directory for this mission. Free-text passenger names are not accepted.",
        field: "personnelManifest",
      },
      { status: 400 }
    );
  }
  const crewSizeRaw = body.crewSize === undefined ? body.crew_size : body.crewSize;
  const crewParsedRaw = parseInt(String(crewSizeRaw ?? ""), 10);
  const crewParsed =
    Number.isFinite(crewParsedRaw) && crewParsedRaw >= namedPeople.length
      ? crewParsedRaw
      : namedPeople.length;

  // Scenario B: public-transport missions. The team travels by public
  // transport instead of a 1PWR vehicle (e.g. no vehicles available).
  // Requires management approval (already gated by approval_status flow)
  // and a written justification of at least 20 characters.
  const transportModeRaw = String(body.transportMode || body.transport_mode || "company_vehicle").toLowerCase();
  type TransportMode = "company_vehicle" | "public_transport" | "third_party" | "personal_vehicle";
  const transportMode: TransportMode =
    transportModeRaw === "public_transport" ||
    transportModeRaw === "third_party" ||
    transportModeRaw === "personal_vehicle"
      ? (transportModeRaw as TransportMode)
      : "company_vehicle";
  const transportJustification = String(
    body.publicTransportJustification ||
      body.transport_justification ||
      body.public_transport_justification ||
      "",
  ).trim();
  if (transportMode !== "company_vehicle") {
    if (transportJustification.length < 20) {
      return NextResponse.json(
        {
          error:
            "Non-company-vehicle missions (public transport, third-party, personal vehicle) require a justification of at least 20 characters (e.g. 'no vehicles available for this date range').",
          field: "publicTransportJustification",
        },
        { status: 400 },
      );
    }
  }

  const departureLocation = String(body.departureLocation || body.departure_location || "HQ");
  const numOrNull = (v: unknown): number | null => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  const stopsWithCoords = (Array.isArray(body.stops) ? body.stops : []).map(
    (s: { location?: string; loadOut?: string; loadIn?: string; notes?: string; lat?: number; lng?: number }, i: number) => ({
      ...(stops[i] || { location: String(s.location || ""), loadOut: "", loadIn: "", notes: "" }),
      lat: typeof s.lat === "number" ? s.lat : null,
      lng: typeof s.lng === "number" ? s.lng : null,
    })
  );

  const fuel = await buildMissionFuelSnapshot(db, {
    organizationId,
    transportMode,
    tripShape,
    departureLocation,
    departureLat: numOrNull(body.departureLat),
    departureLng: numOrNull(body.departureLng),
    destination,
    destinationLat: numOrNull(body.destinationLat),
    destinationLng: numOrNull(body.destinationLng),
    stops: stopsWithCoords,
    vehicleClass: String(body.requiredVehicleClass || body.required_vehicle_class || "") || null,
    vehicleId: body.fuelVehicleId ? String(body.fuelVehicleId) : null,
    kmPerLitre: body.fuelKmPerLitre as number | null | undefined,
    lPer100km: body.fuelLPer100km as number | null | undefined,
    pumpPricePerLitre: body.fuelPumpPrice as number | null | undefined,
    safetyFactor: body.fuelSafetyFactor as number | null | undefined,
    currency: body.fuelCurrency != null ? String(body.fuelCurrency) : null,
    disposition: normalizeFuelDisposition(body.fuelDisposition ?? body.fuel_disposition),
    clientSnapshot: (body.fuel as Partial<MissionFuelSnapshot> | undefined) ?? null,
  });

  const write = () => insertPlannedMission(db, {
    organizationId,
    title: String(body.title || ""),
    destination,
    departureLocation,
    departureDate: String(body.departureDate || ""),
    returnDate: String(body.returnDate || ""),
    missionType: String(body.missionType || "other"),
    passengers:
      String(body.passengers || "").trim() ||
      namedPeople.map((p: { name: string }) => String(p.name || "").trim()).filter(Boolean).join(", "),
    crewSize: crewParsed,
    personnelManifest: namedPeople,
    loadoutSummary: String(body.loadoutSummary || ""),
    notes: String(body.notes || ""),
    createdById: user.id,
    createdByName: user.name || user.email,
    missionProfile: String(body.missionProfile || "local"),
    tripShape,
    stops: stopsWithCoords,
    requiredVehicleClass: String(body.requiredVehicleClass || ""),
    rrStatus: String(body.rrStatus || "na"),
    transportMode,
    publicTransportJustification: transportJustification,
    assetsBeingMoved: !!body.assetsBeingMoved,
    linkedManifestIds: Array.isArray(body.linkedManifestIds)
      ? (body.linkedManifestIds as unknown[]).filter((s): s is string => typeof s === "string")
      : [],
    initialApprovalStatus,
    fuel,
    fuelCalculatorDerived: inferFuelCalculatorDerivedFromSnapshot(fuel),
  });

  const result = initialApprovalStatus === "pending"
    ? submitWithMissionDuplicateReview(db, {
        organizationId, createdById: user.id, title: String(body.title || ""), destination, departureLocation,
        departureDate: String(body.departureDate || ""), returnDate: String(body.returnDate || ""),
      }, body.duplicateReview, actorFrom(user), write)
    : { ok: true as const, id: write(), replacedId: undefined, separateReason: undefined };
  if (!result.ok) return NextResponse.json(result.review, { status: 409 });
  const { id } = result;
  const row = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
  recordMutation(db, {
    entityType: "mission",
    entityId: id,
    organizationId,
    action: "create",
    actor: actorFrom(user),
    after: {
      title: row.title,
      destination: row.destination,
      departure_date: row.departure_date,
      mission_profile: row.mission_profile,
      trip_shape: row.trip_shape,
      required_vehicle_class: row.required_vehicle_class,
      crew_size: row.crew_size,
      personnel_manifest_count: namedPeople.length,
      stop_count: stops.length,
      replacedMissionId: result.replacedId,
    },
    reason: result.separateReason ? `Separate mission: ${result.separateReason}` : undefined,
  });
  if (initialApprovalStatus === "pending") {
    // Approvers are pull-only today — email them so a submission never sits
    // unseen. Best-effort: outcome is audit-logged inside the notify call.
    await notifyMissionApproversOfSubmission(db, id, "create");
  }
  return NextResponse.json(row, { status: 201 });
}
