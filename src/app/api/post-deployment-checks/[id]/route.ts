import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { isFleetManagementForOrg } from "@/lib/fleet-lead-scope";
import { recordMutation } from "@/lib/record-mutation-log";
import { auditActorFrom } from "@/lib/mutation-audit";
import { requireFleetUser } from "@/lib/api-guard";

function pdcAudit(row: Record<string, unknown>): Record<string, unknown> {
  return {
    vehicle_id: row.vehicle_id,
    trip_id: row.trip_id,
    overall_status: row.overall_status,
    mechanic_name: row.mechanic_name,
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;

  const { id } = await params;
  const db = getDb();
  const row = db.prepare(`
    SELECT pdc.*, v.code as vehicle_code, v.make as vehicle_make, v.model as vehicle_model
    FROM post_deployment_checks pdc
    JOIN vehicles v ON pdc.vehicle_id = v.id
    WHERE pdc.id = ?
  `).get(id) as Record<string, unknown> | undefined;

  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  return NextResponse.json({
    ...row,
    check_items: typeof row.check_items === "string" ? JSON.parse(row.check_items as string) : row.check_items,
    findings: typeof row.findings === "string" ? JSON.parse(row.findings as string) : row.findings,
    work_order_ids: typeof row.work_order_ids === "string" ? JSON.parse(row.work_order_ids as string) : row.work_order_ids,
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const user = await getVerifiedFleetUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const db = getDb();
  const org = request.nextUrl.searchParams.get("org") || "1pwr_lesotho";
  if (!isFleetManagementForOrg(db, org, user)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
  }

  const row = db
    .prepare("SELECT * FROM post_deployment_checks WHERE id = ? AND organization_id = ?")
    .get(id, org) as Record<string, unknown> | undefined;
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  recordMutation(db, {
    entityType: "post_deployment_check",
    entityId: id,
    organizationId: org,
    action: "delete",
    actor: auditActorFrom(user, {}),
    before: pdcAudit(row),
  });

  const result = db.prepare(
    "DELETE FROM post_deployment_checks WHERE id = ? AND organization_id = ?"
  ).run(id, org);

  if (result.changes === 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ success: true });
}
