import { resolveIdParam } from "@/lib/human-ref";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { verifyFleetIntegrationKey } from "@/lib/integration-auth";
import { actorFrom, recordMutation } from "@/lib/record-mutation-log";
import { hrUpdateConflicts, isMissionDecided, missionDecisionBlock } from "@/lib/mission-decision-rules";
import { snapshotMissionFuelApprovalBaseline } from "@/lib/mission-fuel-approval";
import { missionRowToIntegrationPayload } from "@/lib/mission-integration-payload";

export const runtime = "nodejs";

function toIso(value: unknown): string {
  const text = String(value || "").trim();
  if (!text) return new Date().toISOString();
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) return new Date().toISOString();
  return d.toISOString();
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  if (!verifyFleetIntegrationKey(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id: rawId } = await params;
  const id = resolveIdParam(getDb(), "M", rawId);
  const db = getDb();
  const row = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json(missionRowToIntegrationPayload(db, row));
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  if (!verifyFleetIntegrationKey(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id: rawId } = await params;
  const id = resolveIdParam(getDb(), "M", rawId);
  const body = (await request.json()) as Record<string, unknown>;
  const db = getDb();
  const row = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const action = String(body.action || "").toLowerCase();
  const now = new Date().toISOString();
  const syncSource = String(body.syncSource || "hr_portal");
  const reason = String(body.reason || body.rejectionReason || body.revisionReason || "").trim();

  let approvalStatus = String(row.approval_status || "pending");
  if (action === "approve") {
    approvalStatus = "approved";
  } else if (action === "reject") {
    approvalStatus = "rejected";
  } else if (action === "revise") {
    approvalStatus = "revision_requested";
  } else if (action === "resubmit") {
    approvalStatus = "pending";
  } else if (body.hrRequestStatus) {
    const status = String(body.hrRequestStatus).toLowerCase();
    if (status === "approved") approvalStatus = "approved";
    else if (status === "rejected") approvalStatus = "rejected";
    else if (status === "revise and resubmit") approvalStatus = "revision_requested";
    else if (status === "resubmitted" || status === "submitted") approvalStatus = "pending";
  }

  const incomingSourceAt = toIso(body.sourceUpdatedAt);
  const block = missionDecisionBlock(row);
  if (block || hrUpdateConflicts(row, approvalStatus, Date.parse(incomingSourceAt))) {
    recordMutation(db, {
      entityType: "mission",
      entityId: id,
      organizationId: String(row.organization_id || ""),
      action: "sync_conflict",
      actor: actorFrom({ id: "integration", name: "HR integration" }),
      before: {
        approval_status: row.approval_status,
        lifecycle_status: row.lifecycle_status,
        hr_source_updated_at: row.hr_source_updated_at,
      },
      after: {
        attempted_action: body.action,
        attempted_source_updated_at: incomingSourceAt,
      },
      reason: block ? "mission_closed" : "first_writer_wins",
    });
    return NextResponse.json(
      {
        error: block || "Conflict: mission decision already finalized",
        approval_status: row.approval_status,
        hr_source_updated_at: row.hr_source_updated_at,
      },
      { status: 409 }
    );
  }
  // HR repeating the standing decision changes nothing, including who made it.
  if (isMissionDecided(row) && approvalStatus === String(row.approval_status || "").toLowerCase()) {
    return NextResponse.json(missionRowToIntegrationPayload(db, row));
  }

  db.prepare(
    `UPDATE missions
     SET approval_status = ?,
         rejection_reason = ?,
         approved_at = CASE WHEN ? = 'approved' OR ? = 'rejected' THEN ? ELSE approved_at END,
         approved_by_id = CASE WHEN ? = 'approved' OR ? = 'rejected' THEN 'integration' ELSE approved_by_id END,
         approved_by_name = CASE WHEN ? = 'approved' OR ? = 'rejected' THEN 'HR integration' ELSE approved_by_name END,
         approval_source = ?,
         hr_request_status = ?,
         hr_sync_source = ?,
         hr_source_updated_at = ?,
         updated_at = ?
     WHERE id = ?`
  ).run(
    approvalStatus,
    reason,
    approvalStatus,
    approvalStatus,
    now,
    approvalStatus,
    approvalStatus,
    approvalStatus,
    approvalStatus,
    syncSource,
    String(body.hrRequestStatus || ""),
    syncSource,
    incomingSourceAt,
    now,
    id
  );

  const updated = db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown>;
  const prevApproval = String(row.approval_status || "").toLowerCase();
  const nextApproval = String(updated.approval_status || "").toLowerCase();
  if (prevApproval !== "approved" && nextApproval === "approved") {
    snapshotMissionFuelApprovalBaseline(db, id);
  }
  recordMutation(db, {
    entityType: "mission",
    entityId: id,
    organizationId: String(row.organization_id || ""),
    action: "status_sync",
    actor: actorFrom({ id: "integration", name: "HR integration" }),
    before: {
      approval_status: row.approval_status,
      hr_source_updated_at: row.hr_source_updated_at,
    },
    after: {
      approval_status: updated.approval_status,
      approval_source: updated.approval_source,
      hr_source_updated_at: updated.hr_source_updated_at,
    },
    reason: action || "hr_status_sync",
  });

  return NextResponse.json(missionRowToIntegrationPayload(db, updated));
}

