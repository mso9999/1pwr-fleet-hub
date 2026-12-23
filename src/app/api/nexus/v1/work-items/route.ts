import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { verifyFleetReadUser } from "@/lib/server-auth";
import { canAllocateFleetVehicleForOrg, canApproveMissionRequests } from "@/lib/vehicle-check-approvers";
import { fleetWorkItems, nexusCounts, NEXUS_WORK_ITEM_LIMIT, type FleetWorkMission } from "@/lib/nexus-work-items";

export const dynamic = "force-dynamic";

const COLUMNS = `m.id, m.organization_id, m.title, m.destination, m.departure_date, m.approval_status,
  m.lifecycle_status, m.trip_id, m.assigned_vehicle_id, v.code AS assigned_vehicle_code,
  m.created_at, m.updated_at`;
const FROM = "FROM missions m LEFT JOIN vehicles v ON m.assigned_vehicle_id = v.id";
const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * GET /api/nexus/v1/work-items[?countryCode=LS]
 * Read-only My Work feed for Nexus (Firebase ID token, same project). Returns the caller's
 * complete active mission obligations (capped); Nexus applies view/search/sort/paging.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const unsupported = [...params.keys()].find((key) => key !== "countryCode");
  if (unsupported) return json({ error: "unsupported_parameter", parameter: unsupported }, 400);

  const { user, reason } = await verifyFleetReadUser(request);
  if (!user) return json({ error: "unauthorized", reason }, reason === "no_bearer" || reason === "bad_token" ? 401 : 403);

  const db = getDb();
  const countryCode = (params.get("countryCode") || "").trim().toUpperCase();
  let orgs: string[];
  if (countryCode) {
    if (!/^[A-Z]{2}$/.test(countryCode)) return json({ error: "unknown_scope" }, 400);
    orgs = (db.prepare("SELECT id FROM organizations WHERE upper(country) = ?").all(countryCode) as { id: string }[]).map((r) => r.id);
    if (!orgs.length) return json({ error: "unknown_scope" }, 400);
  } else {
    orgs = [user.organizationId];
  }

  const limit = NEXUS_WORK_ITEM_LIMIT + 1;
  const marks = orgs.map(() => "?").join(",");
  const mine = db
    .prepare(`SELECT ${COLUMNS} ${FROM} WHERE m.created_by_id = ? ${countryCode ? `AND m.organization_id IN (${marks})` : ""} ORDER BY m.updated_at DESC LIMIT ?`)
    .all(user.id, ...(countryCode ? orgs : []), limit) as FleetWorkMission[];
  const pending: FleetWorkMission[] = [];
  const approved: FleetWorkMission[] = [];
  for (const org of orgs) {
    // Same server-side grants as /api/me/mission-request-can-approve.
    if (await canApproveMissionRequests(db, org, user.email, user.role)) {
      pending.push(...(db
        .prepare(`SELECT ${COLUMNS} ${FROM} WHERE m.organization_id = ? AND lower(COALESCE(m.approval_status,'')) = 'pending' ORDER BY m.departure_date LIMIT ?`)
        .all(org, limit) as FleetWorkMission[]));
    }
    if (await canAllocateFleetVehicleForOrg(db, org, user.email, user.role)) {
      approved.push(...(db
        .prepare(`SELECT ${COLUMNS} ${FROM} WHERE m.organization_id = ? AND lower(COALESCE(m.approval_status,'')) = 'approved'
                  AND lower(COALESCE(m.lifecycle_status,'active')) = 'active' AND COALESCE(m.trip_id,'') <> '' ORDER BY m.departure_date LIMIT ?`)
        .all(org, limit) as FleetWorkMission[]));
    }
  }

  const all = fleetWorkItems({ mine, pendingForApprover: pending, approvedForAllocator: approved });
  const items = all.slice(0, NEXUS_WORK_ITEM_LIMIT);
  return json({
    schemaVersion: 1,
    source: "fm",
    asOf: new Date().toISOString(),
    effectiveScope: countryCode ? { countryCode } : {},
    counts: nexusCounts(all),
    items,
    total: all.length,
    truncated: all.length > items.length,
    nextCursor: null,
  });
}
