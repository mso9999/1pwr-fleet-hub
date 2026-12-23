import { NextRequest, NextResponse } from "next/server";
import { syncSitesFromFirestore } from "@/lib/firestore-sync";
import { requireFleetUser } from "@/lib/api-guard";

/**
 * POST /api/sync/sites
 * READ-ONLY sync: fetches sites only from PR Firestore `referenceData_sites`.
 * For sites + departments in one call, use POST /api/sync/pr-reference.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;

  const org = request.nextUrl.searchParams.get("org") || "1pwr_lesotho";
  const result = await syncSitesFromFirestore(org);
  return NextResponse.json(result, { status: result.success ? 200 : 502 });
}
