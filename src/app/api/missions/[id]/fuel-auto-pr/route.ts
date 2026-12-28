import { resolveIdParam } from "@/lib/human-ref";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { isFleetManagementForOrg } from "@/lib/fleet-lead-scope";
import { tryAutoCreateApprovedFuelPr } from "@/lib/mission-fuel-auto-pr";

export const runtime = "nodejs";

/**
 * POST /api/missions/[id]/fuel-auto-pr — retry auto-approved fuel PR creation after a transient error.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const user = await getVerifiedFleetUser(request);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: rawId } = await params;
  const db = getDb();
  const missionId = resolveIdParam(db, "M", rawId);
  const m = db.prepare("SELECT * FROM missions WHERE id = ?").get(missionId) as Record<string, unknown> | undefined;
  if (!m) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const orgId = String(m.organization_id || "1pwr_lesotho");
  const callerOrg = String(user.organizationId || "1pwr_lesotho");
  if (callerOrg !== orgId) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (!isFleetManagementForOrg(db, orgId, user)) {
    return NextResponse.json(
      { error: "Only fleet management for this organization may retry auto fuel PO creation." },
      { status: 403 }
    );
  }

  const tripId = String(m.trip_id || "").trim();
  if (!tripId) {
    return NextResponse.json({ error: "Create the trip before requesting a fuel PO." }, { status: 409 });
  }

  const trip = db
    .prepare(
      `SELECT t.vehicle_id, v.code AS vehicle_code FROM trips t LEFT JOIN vehicles v ON v.id = t.vehicle_id WHERE t.id = ?`
    )
    .get(tripId) as { vehicle_id: string; vehicle_code: string | null } | undefined;
  if (!trip?.vehicle_id) {
    return NextResponse.json({ error: "Trip vehicle not found." }, { status: 409 });
  }

  const result = await tryAutoCreateApprovedFuelPr(db, {
    missionId,
    tripId,
    vehicleId: String(trip.vehicle_id),
    vehicleCode: trip.vehicle_code,
    force: true,
  });

  const row = db.prepare("SELECT fuel_pr_id, fuel_pr_number, fuel_pr_status, fuel_pr_error FROM missions WHERE id = ?").get(
    missionId
  );
  return NextResponse.json({ result, mission: row }, { status: result.created ? 201 : 200 });
}