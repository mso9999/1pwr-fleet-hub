import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { isCronOrFleetAdmin } from "@/lib/cron-auth";
import { runUnclosedArchive } from "@/lib/unclosed-archive-job";

/**
 * POST /api/sync/unclosed-archive[?dryRun=1]
 * Daily pass over trips and missions past their planned end that nobody closed out: 1st reminder
 * (end + 3 days), 2nd reminder (end + 10 days, fleet management copied), then archive (end + 21 days,
 * status `archived_unclosed`, never deleted). A reminder counts only when an email was actually delivered to at least one recipient (WhatsApp group posts go out alongside email but never count on their own, and skipped/dry-run WhatsApp results never count);
 * without FM_SMTP_* nothing is recorded as sent and nothing is archived. The archive step also needs
 * FM_UNCLOSED_ARCHIVE_ENABLED=1; without it the job only reminds.
 * `dryRun=1` sends nothing and writes nothing; the summary lists references and stages, never addresses.
 * Auth: X-API-Key (DRAFT_CLEANUP_SECRET) like /api/sync/stale-approvals, or fleet management / admin.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!(await isCronOrFleetAdmin(req))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const dryRun = ["1", "true", "yes"].includes((req.nextUrl.searchParams.get("dryRun") || "").toLowerCase());
  const summary = await runUnclosedArchive(getDb(), { dryRun });
  return NextResponse.json({ success: true, ...summary });
}
