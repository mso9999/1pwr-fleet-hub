import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { resolveIdParam } from "@/lib/human-ref";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { cancelTripDidNotTravel } from "@/lib/trip-cancel";

const MESSAGES: Record<string, string> = {
  not_found: "Trip not found",
  forbidden: "Only the requester, the trip's creator or driver, or fleet management may cancel this trip.",
  departed: "This trip has already departed. Check it in instead.",
  checked_in: "This trip has already been checked in.",
  not_active: "This trip is already cancelled or archived.",
};

/**
 * POST /api/trips/{id}/cancel  { reason?: string, closeMission?: boolean }
 * "Cancel trip (did not travel)": only before departure. Keeps the row as cancelled; with closeMission
 * (default true) the linked mission is withdrawn too.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const user = await getVerifiedFleetUser(request);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id: rawId } = await params;
  const db = getDb();
  const id = resolveIdParam(db, "T", rawId);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const result = cancelTripDidNotTravel(db, id, user, {
    reason: typeof body.reason === "string" ? body.reason : "",
    closeMission: body.closeMission === undefined ? true : body.closeMission === true,
  });
  if (!result.ok) {
    return NextResponse.json({ error: MESSAGES[result.reason], reason: result.reason }, { status: result.status });
  }
  return NextResponse.json({ success: true, closedMission: result.closedMission, missionId: result.missionId });
}
