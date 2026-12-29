import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { verifyFleetIntegrationKey } from "@/lib/integration-auth";
import { insertPlannedMission } from "@/lib/missions";
import { actorFrom, recordMutation } from "@/lib/record-mutation-log";
import { missionRowToIntegrationPayload } from "@/lib/mission-integration-payload";

export const runtime = "nodejs";

const SOURCE = "works_plan";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Draft missions from an issued Nexus works plan (uGridPREDICT).
 * Auth: X-Fleet-Integration-Key. Missions are created as DRAFT: FM approvers review,
 * assign the vehicle and approve as usual. The planned vehicle and driver go into the
 * notes as a suggestion only; nothing is reserved. `sourceRef` (wp:<plan>:v<n>:<row>)
 * makes a retry return the existing mission. Writes need FLEET_WORKS_PLAN_MISSIONS=1.
 */
export function GET(request: NextRequest): NextResponse {
  if (!verifyFleetIntegrationKey(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ref = request.nextUrl.searchParams.get("sourceRef") || "";
  const prefix = request.nextUrl.searchParams.get("sourcePrefix") || "";
  if (!ref && !prefix) {
    return NextResponse.json({ error: "sourceRef or sourcePrefix is required" }, { status: 422 });
  }
  const db = getDb();
  const rows = (ref
    ? db.prepare("SELECT * FROM missions WHERE source_system = ? AND source_ref = ?").all(SOURCE, ref)
    : db.prepare("SELECT * FROM missions WHERE source_system = ? AND source_ref LIKE ? ESCAPE '\\' ORDER BY created_at LIMIT 400")
        .all(SOURCE, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)) as Array<Record<string, unknown>>;
  return NextResponse.json(rows.map((row) => missionRowToIntegrationPayload(db, row)));
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!verifyFleetIntegrationKey(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (process.env.FLEET_WORKS_PLAN_MISSIONS !== "1") {
    return NextResponse.json({ error: "Works plan missions are switched off (FLEET_WORKS_PLAN_MISSIONS)" }, { status: 503 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const sourceRef = String(body.sourceRef || "").trim();
  const organizationId = String(body.organizationId || "").trim();
  const departureDate = String(body.departureDate || "");
  const returnDate = String(body.returnDate || "");
  if (!/^wp:[\w.-]+:v\d+:[\w.+-]+$/.test(sourceRef) || sourceRef.length > 200) {
    return NextResponse.json({ error: "sourceRef must look like wp:<plan>:v<version>:<row>", field: "sourceRef" }, { status: 422 });
  }
  if (!organizationId) {
    return NextResponse.json({ error: "organizationId is required", field: "organizationId" }, { status: 422 });
  }
  if (!DATE.test(departureDate) || !DATE.test(returnDate) || returnDate < departureDate) {
    return NextResponse.json({ error: "departureDate and returnDate must be YYYY-MM-DD, return on or after departure" }, { status: 422 });
  }

  const db = getDb();
  const existing = db
    .prepare("SELECT * FROM missions WHERE source_system = ? AND source_ref = ? LIMIT 1")
    .get(SOURCE, sourceRef) as Record<string, unknown> | undefined;
  if (existing) {
    return NextResponse.json({ ...missionRowToIntegrationPayload(db, existing), created: false });
  }

  const manifest = (Array.isArray(body.personnelManifest) ? body.personnelManifest : [])
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object" && !!(p as Record<string, unknown>).employee_id)
    .slice(0, 60)
    .map((p) => ({
      employee_id: String(p.employee_id),
      name: String(p.name || p.employee_id),
      department: p.department ? String(p.department) : null,
      country: p.country ? String(p.country) : null,
    }));
  const suggestion = [
    body.plannedVehicleLabel ? `Véhicule prévu / planned vehicle: ${String(body.plannedVehicleLabel)}` : "",
    body.plannedDriverName ? `Chauffeur prévu / planned driver: ${String(body.plannedDriverName)}` : "",
  ].filter(Boolean).join("\n");
  const notes = [String(body.notes || "").slice(0, 1500), suggestion,
    `Planning des travaux (Nexus) ${sourceRef}`].filter(Boolean).join("\n");

  const id = insertPlannedMission(db, {
    organizationId,
    title: String(body.title || `Works plan ${sourceRef}`).slice(0, 200),
    destination: String(body.destination || "").slice(0, 300),
    departureLocation: String(body.departureLocation || "").slice(0, 300),
    departureDate,
    returnDate,
    missionType: "works_plan",
    passengers: manifest.map((p) => p.name).join(", "),
    crewSize: Math.max(1, manifest.length || Number(body.crewSize) || 1),
    personnelManifest: manifest,
    loadoutSummary: String(body.loadoutSummary || "").slice(0, 1000),
    notes,
    createdById: "integration",
    createdByName: "Works plan (Nexus)",
    missionProfile: "field",
    requiredVehicleClass: String(body.requiredVehicleClass || ""),
    initialApprovalStatus: "draft",
  });
  db.prepare("UPDATE missions SET source_system = ?, source_ref = ? WHERE id = ?").run(SOURCE, sourceRef, id);
  const row = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
  recordMutation(db, {
    entityType: "mission",
    entityId: id,
    organizationId,
    action: "create",
    actor: actorFrom({ id: "integration", name: "Works plan (Nexus)" }),
    after: { source_ref: sourceRef, title: row.title, destination: row.destination, approval_status: row.approval_status },
    reason: "created_from_works_plan",
  });
  return NextResponse.json({ ...missionRowToIntegrationPayload(db, row), created: true }, { status: 201 });
}
