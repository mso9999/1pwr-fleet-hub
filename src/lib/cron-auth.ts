import type { NextRequest } from "next/server";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { isFleetManagementRole } from "@/lib/fleet-roles";

/** X-API-Key (or ?key=) equal to DRAFT_CLEANUP_SECRET: the secret the scheduled GitHub workflows send. */
export function hasCronSecret(req: NextRequest): boolean {
  const expected = String(process.env.DRAFT_CLEANUP_SECRET || "").trim();
  if (!expected) return false;
  const provided = req.headers.get("x-api-key")?.trim() || req.nextUrl.searchParams.get("key")?.trim() || "";
  return provided !== "" && provided === expected;
}

/** Cron secret, or a signed-in fleet management / admin user. */
export async function isCronOrFleetAdmin(req: NextRequest): Promise<boolean> {
  if (hasCronSecret(req)) return true;
  const user = await getVerifiedFleetUser(req);
  const role = String(user?.role || "").toLowerCase();
  return !!user && (isFleetManagementRole(user.role || "") || role === "superadmin" || role === "admin");
}
