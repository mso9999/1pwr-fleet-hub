import { NextResponse } from "next/server";
import { verifyFleetUser, type VerifiedFleetUser } from "@/lib/server-auth";

/**
 * Route guard for internal Fleet Hub client APIs (browser → Fleet Hub).
 *
 * Returns the verified Fleet user, or a ready 401/403 response for anonymous,
 * invalid, deactivated or FM-disabled callers. Usage:
 *
 *   const guard = await requireFleetUser(request);
 *   if (!guard.user) return guard.response;
 *   const user = guard.user;
 *
 * Machine callers use their own key schemes (HR deployments, integrations,
 * site-ingest, cron syncs) and do not go through this guard.
 */
export type FleetGuardResult =
  | { user: VerifiedFleetUser; response?: undefined }
  | { user: null; response: NextResponse };

export async function requireFleetUser(request: Request): Promise<FleetGuardResult> {
  const { user, reason } = await verifyFleetUser(request);
  if (user) return { user };
  const forbidden = reason === "deactivated" || reason === "fm_access_disabled";
  return {
    user: null,
    response: NextResponse.json(
      { error: forbidden ? "Fleet Hub access is disabled for this account" : "Unauthorized", reason },
      { status: forbidden ? 403 : 401 }
    ),
  };
}
