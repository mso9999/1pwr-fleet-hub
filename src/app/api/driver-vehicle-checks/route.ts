import { NextRequest, NextResponse } from "next/server";
import { issuedProvisionalDriverBlock } from "@/lib/approved-drivers";
import { getDb } from "@/lib/db";
import { recordMutation } from "@/lib/record-mutation-log";
import { auditActorFrom } from "@/lib/mutation-audit";
import { evaluateTransmissionGate } from "@/lib/transmission-scope";
import { resolveDepartingCheckAnchor } from "@/lib/eligible-for-departure";
import { validateOfficeToolkit } from "@/lib/office-toolkit";
import { v4 as uuidv4 } from "uuid";
import { requireFleetUser } from "@/lib/api-guard";

const STATUS_CHECK_FIELDS = [
  "electrics_front_lights", "electrics_rear_lights", "electrics_indicators",
  "electrics_brake_lights", "electrics_horn", "electrics_windows",
  "electrics_central_locking", "electrics_wipers", "electrics_dashboard_gauges",
  "electrics_ac_heating", "fluids_engine_oil", "fluids_engine_coolant",
  "fluids_power_steering", "fluids_transmission", "fluids_fuel",
  "drive_steering", "drive_brakes", "drive_tire_pressure",
  "visual_spare_wheel_condition", "visual_doors",
] as const;

const EQUIP_FIELDS = [
  "equip_jack", "equip_spare_wheel", "equip_triangle", "equip_jump_leads",
  "equip_fire_extinguisher", "equip_phone_charger", "equip_first_aid_kit",
  "equip_flashlight", "equip_tool_wheel_spanners", "equip_tool_multimeter",
  "equip_tool_cable_cutters", "equip_tool_pliers", "equip_tool_tow_straps",
  "equip_tool_inverter",
] as const;

function camelToSnake(s: string): string {
  return s.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
}

type PassengerTravelMode = "on_vehicle" | "straggler_public_transport";

interface ManifestPassenger {
  employee_id: string;
  name: string;
  department?: string | null;
  country?: string | null;
  travel_mode?: PassengerTravelMode;
  notes?: string;
}

/**
 * Normalize the incoming passenger manifest into a stable JSON shape.
 * The canonical reference is `employee_id` (from the HR directory); a name
 * snapshot is kept for display/audit history. Free-text entries without an
 * employee_id are rejected so the manifest can never contain ambiguous names.
 *
 * `travel_mode` defaults to `on_vehicle` for back-compat with pre-2026-07
 * manifests; `straggler_public_transport` marks a passenger who missed the
 * company-vehicle departure and is travelling to the site separately.
 */
function normalizePassengerManifest(raw: unknown): ManifestPassenger[] {
  if (!Array.isArray(raw)) return [];
  const out: ManifestPassenger[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const o = entry as Record<string, unknown>;
    const employeeId = String(o.employee_id ?? o.employeeId ?? "").trim();
    if (!employeeId) continue;
    if (seen.has(employeeId)) continue;
    seen.add(employeeId);
    const rawMode = String(o.travel_mode ?? "on_vehicle").toLowerCase();
    const travelMode: PassengerTravelMode =
      rawMode === "straggler_public_transport" ? "straggler_public_transport" : "on_vehicle";
    const notesRaw = typeof o.notes === "string" ? o.notes.trim().slice(0, 200) : "";
    out.push({
      employee_id: employeeId,
      name: String(o.name ?? "").trim(),
      department: o.department != null ? String(o.department) : null,
      country: o.country != null ? String(o.country) : null,
      travel_mode: travelMode,
      notes: notesRaw || undefined,
    });
  }
  return out;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;

  try {
  const db = getDb();
  const sp = request.nextUrl.searchParams;
  const org = sp.get("org") || "1pwr_lesotho";

  let query = `
    SELECT dvc.*, v.code as vehicle_code, v.make as vehicle_make, v.model as vehicle_model
    FROM driver_vehicle_checks dvc
    JOIN vehicles v ON dvc.vehicle_id = v.id
    WHERE dvc.organization_id = ?
  `;
  const params: unknown[] = [org];

  const vehicleId = sp.get("vehicleId");
  if (vehicleId) { query += " AND dvc.vehicle_id = ?"; params.push(vehicleId); }

  const direction = sp.get("direction");
  if (direction) { query += " AND dvc.direction = ?"; params.push(direction); }

  const from = sp.get("from");
  if (from) { query += " AND dvc.check_date >= ?"; params.push(from); }

  const to = sp.get("to");
  if (to) { query += " AND dvc.check_date <= ?"; params.push(to); }

  const passOnly = sp.get("passOnly");
  if (passOnly === "true") { query += " AND dvc.overall_pass = 1"; }

  const limit = parseInt(sp.get("limit") || "100", 10);
  const offset = parseInt(sp.get("offset") || "0", 10);
  query += " ORDER BY dvc.created_at DESC LIMIT ? OFFSET ?";
  params.push(limit, offset);

  const rows = db.prepare(query).all(...params);
  return NextResponse.json(rows);
  } catch (err) {
    console.error("[driver-vehicle-checks] GET error:", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;
  try {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    if (!body.vehicleId || typeof body.vehicleId !== "string") {
      return NextResponse.json({ error: "vehicleId is required" }, { status: 400 });
    }

    const user = guard.user;
    const db = getDb();

    // Defensive: legacy production DBs may predate trip_id. getDb()'s ensurePhase1Schema should handle this,
    // but we re-assert here so a single stale deploy can't block check submission.
    const dvcCols = db
      .prepare("PRAGMA table_info(driver_vehicle_checks)")
      .all() as Array<{ name: string }>;
    if (!dvcCols.some((c) => c.name === "trip_id")) {
      db.exec("ALTER TABLE driver_vehicle_checks ADD COLUMN trip_id TEXT DEFAULT NULL");
      db.exec("CREATE INDEX IF NOT EXISTS idx_dvc_trip ON driver_vehicle_checks(trip_id)");
    }
    if (!dvcCols.some((c) => c.name === "passenger_manifest")) {
      db.exec("ALTER TABLE driver_vehicle_checks ADD COLUMN passenger_manifest TEXT NOT NULL DEFAULT '[]'");
    }
    if (!dvcCols.some((c) => c.name === "driver_hr_employee_id")) {
      db.exec("ALTER TABLE driver_vehicle_checks ADD COLUMN driver_hr_employee_id TEXT NOT NULL DEFAULT ''");
    }
    if (!dvcCols.some((c) => c.name === "mission_id")) {
      db.exec("ALTER TABLE driver_vehicle_checks ADD COLUMN mission_id TEXT DEFAULT NULL");
      db.exec("CREATE INDEX IF NOT EXISTS idx_dvc_mission ON driver_vehicle_checks(mission_id)");
    }

    const direction = String(body.direction || "departing").trim().toLowerCase();
    if (direction !== "departing" && direction !== "returning") {
      return NextResponse.json({ error: "Invalid check direction" }, { status: 400 });
    }
    const toolkit = validateOfficeToolkit(direction, body.officeCoverage, body.officeToolkitChecks);
    if (!toolkit.ok) {
      return NextResponse.json({ error: toolkit.error, reason: "office_toolkit" }, { status: 400 });
    }
    const organizationIdEarly = String(body.organizationId || "1pwr_lesotho");
    let departingTripId: string | null = null;
    let departingMissionId: string | null = null;

    // Policy gate: a departing check must name an approved mission (via its
    // trip, or the mission itself when the trip has not been created yet).
    // Returning checks are not deployments and stay ungated.
    if (direction === "departing") {
      const anchor = resolveDepartingCheckAnchor(db, {
        organizationId: organizationIdEarly,
        vehicleId: String(body.vehicleId),
        selectionId: String(body.tripId || ""),
      });
      if (!anchor.ok) {
        return NextResponse.json({ error: anchor.error, reason: anchor.reason }, { status: 400 });
      }
      departingTripId = anchor.tripId;
      departingMissionId = anchor.missionId;
    }

    const id = uuidv4();
    const now = new Date().toISOString();
    const today = now.slice(0, 10);

    const statusValues: Record<string, string> = {};
    for (const dbCol of STATUS_CHECK_FIELDS) {
      const camelKey = dbCol.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      statusValues[dbCol] = body[camelKey] === "fail" ? "fail" : "pass";
    }

    const equipValues: Record<string, number> = {};
    for (const dbCol of EQUIP_FIELDS) {
      const camelKey = dbCol.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      equipValues[dbCol] = body[camelKey] === 0 || body[camelKey] === false ? 0 : 1;
    }

    const hasFail = Object.values(statusValues).some((v) => v === "fail");
    const exceptionItems = (body.exceptionItems as unknown[]) || [];
    const hasExceptions = hasFail && exceptionItems.length > 0;
    const overallPass = !hasFail || (hasExceptions && body.exceptionApproved === true);

    const failureDescriptions = body.failureDescriptions || {};

    const passengerManifest = normalizePassengerManifest(body.passengerManifest);
    const organizationId = String(body.organizationId || "1pwr_lesotho");
    const driverId = String(body.driverId || "").trim();
    const registeredDriver = driverId
      ? db
          .prepare(
            "SELECT hr_employee_id FROM ehs_approved_drivers WHERE id = ? AND organization_id = ?"
          )
          .get(driverId, organizationId) as { hr_employee_id?: string | null } | undefined
      : undefined;
    // Snapshot the canonical HR employee ID on the checklist. This makes the
    // deployment durable even if the EHS operator register is edited later.
    const driverHrEmployeeId = String(registeredDriver?.hr_employee_id || "").trim();

    // Transmission derate (EHS): an automatic-only driver may not depart in a
    // manual or unrecorded-transmission vehicle. Returning checks are exempt —
    // the vehicle is already out; the driver brings it back.
    if (driverId && direction === "departing") {
      const provisionalBlock = issuedProvisionalDriverBlock(db, organizationId, driverId,
        { vehicleId: String(body.vehicleId || "") });
      if (provisionalBlock) return NextResponse.json({ error: provisionalBlock, reason: "provisional_driver" }, { status: 409 });
      const tg = evaluateTransmissionGate(db, {
        organizationId,
        operatorId: driverId,
        vehicleId: String(body.vehicleId || ""),
      });
      if (tg.status === "blocked") {
        return NextResponse.json({ error: tg.detail, reason: "transmission_scope" }, { status: 409 });
      }
    }

    const cols = [
      "id", "organization_id", "vehicle_id", "trip_id", "mission_id", "driver_id", "driver_hr_employee_id", "driver_name",
      "mileage_km", "check_date", "route_from", "route_to", "direction",
      ...STATUS_CHECK_FIELDS,
      "failure_descriptions", "remarks", "travel_phone_number",
      ...EQUIP_FIELDS, "office_toolkit_status",
      "has_exceptions", "exception_items", "exception_approved",
      "approved_by", "approved_at", "approval_method",
      "overall_pass", "passenger_manifest", "created_at", "updated_at",
    ];

    const placeholders = cols.map(() => "?").join(", ");
    const vals = [
      id,
      body.organizationId || "1pwr_lesotho",
      body.vehicleId,
      direction === "departing" ? departingTripId : (body.tripId || null),
      direction === "departing" ? departingMissionId : null,
      driverId,
      driverHrEmployeeId,
      body.driverName || "",
      body.mileageKm ?? null,
      body.checkDate || today,
      body.routeFrom || "",
      body.routeTo || "",
      direction,
      ...STATUS_CHECK_FIELDS.map((f) => statusValues[f]),
      JSON.stringify(failureDescriptions),
      body.remarks || "",
      typeof body.travelPhoneNumber === "string" ? body.travelPhoneNumber.trim() : "",
      ...EQUIP_FIELDS.map((f) => equipValues[f]),
      toolkit.status,
      hasExceptions ? 1 : 0,
      JSON.stringify(exceptionItems),
      body.exceptionApproved ? 1 : 0,
      body.approvedBy || "",
      body.approvedAt || null,
      body.approvalMethod || "",
      overallPass ? 1 : 0,
      JSON.stringify(passengerManifest),
      now,
      now,
    ];

    const insertCheckAndMaybeWo = db.transaction(() => {
      db.prepare(`INSERT INTO driver_vehicle_checks (${cols.join(", ")}) VALUES (${placeholders})`).run(...vals);

      // Note: no auto-link to a trip. As of 2026-07-01 the policy is that
      // departing DVCs must reference an explicitly-selected, approved-mission
      // trip (validated above). Returning DVCs may carry a tripId if the
      // caller supplies one (e.g. the returning check links back to the same
      // trip), but we never silently bind a DVC to a trip the driver didn't
      // pick — that was the failure mode that left HR blind to the LS SEH
      // deployment on 13/06.

      if (hasFail) {
        const failItems = Object.entries(statusValues)
          .filter(([, v]) => v === "fail")
          .map(([k]) => k.replace(/_/g, " "));
        const failCount = failItems.length;

        if (failCount >= 3) {
          const woId = uuidv4();
          const failDesc = failItems.join(", ");
          db.prepare(`
            INSERT INTO work_orders (id, organization_id, vehicle_id, title, description, type, priority, status, downtime_start, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'inspection-flagged', 'high', 'reported', ?, ?, ?)
          `).run(
            woId,
            body.organizationId || "1pwr_lesotho",
            body.vehicleId,
            `Vehicle check failures (${failCount}): ${failDesc.substring(0, 80)}`,
            `Auto-created from driver vehicle check ${id}. Failed items: ${failDesc}`,
            now, now, now
          );
        }
      }
    });

    insertCheckAndMaybeWo();

    const row = db.prepare(`
    SELECT dvc.*, v.code as vehicle_code, v.make as vehicle_make, v.model as vehicle_model
    FROM driver_vehicle_checks dvc
    JOIN vehicles v ON dvc.vehicle_id = v.id
    WHERE dvc.id = ?
  `).get(id);

    recordMutation(db, {
      entityType: "driver_vehicle_check",
      entityId: id,
      organizationId: String(body.organizationId || "1pwr_lesotho"),
      action: "create",
      actor: auditActorFrom(user, {
        id: String(body.driverId || ""),
        name: String(body.driverName || ""),
      }),
      after: {
        vehicleId: body.vehicleId,
        tripId: direction === "departing" ? departingTripId : (body.tripId || null),
        missionId: departingMissionId,
        overallPass,
        direction,
        officeToolkitStatus: toolkit.status,
        checkDate: body.checkDate || today,
      },
    });

    return NextResponse.json(row, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[driver-vehicle-checks] POST:", err);
    return NextResponse.json(
      {
        error:
          message.includes("FOREIGN KEY") || message.includes("foreign key")
            ? "Invalid vehicle or data reference. Refresh the page and pick the vehicle again."
            : message.includes("SQLITE") || message.includes("no such column")
              ? `Database error while saving the check: ${message}`
              : message,
      },
      { status: 500 }
    );
  }
}
