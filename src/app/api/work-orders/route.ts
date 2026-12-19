import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { recordMutation } from "@/lib/record-mutation-log";
import { auditActorFrom } from "@/lib/mutation-audit";
import { allocateWorkOrderNumber } from "@/lib/work-order-numbers";
import { v4 as uuidv4 } from "uuid";
import { requireFleetUser } from "@/lib/api-guard";

/** Sort modes for the WO list. priority is the legacy default for the global page. */
type SortMode = "priority" | "completed" | "created" | "status";

function resolveSortMode(raw: string | null): SortMode {
  switch (raw) {
    case "completed":
    case "created":
    case "status":
      return raw;
    case "priority":
    default:
      return "priority";
  }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;

  const db = getDb();
  const { searchParams } = new URL(request.url);
  const status = searchParams.get("status");
  const vehicleId = searchParams.get("vehicleId");
  const sort = resolveSortMode(searchParams.get("sort"));

  // completed_at = downtime_end if set, else the latest history row that took the WO into
  // completed/closed. Open WOs return NULL; the client groups them at the top.
  let query = `
    SELECT
      wo.*,
      v.code as vehicle_code,
      v.make as vehicle_make,
      v.model as vehicle_model,
      COALESCE(
        wo.downtime_end,
        (
          SELECT MAX(h.changed_at)
          FROM work_order_status_history h
          WHERE h.work_order_id = wo.id
            AND h.to_status IN ('completed', 'closed')
        )
      ) AS completed_at
    FROM work_orders wo
    JOIN vehicles v ON wo.vehicle_id = v.id
    WHERE wo.organization_id = ?
  `;
  const org = searchParams.get("org") || "1pwr_lesotho";
  const params: string[] = [org];

  if (status) {
    query += " AND wo.status = ?";
    params.push(status);
  }
  if (vehicleId) {
    query += " AND wo.vehicle_id = ?";
    params.push(vehicleId);
  }

  switch (sort) {
    case "completed":
      // Open WOs first (NULL completed_at), then most-recently completed.
      query += " ORDER BY (completed_at IS NULL) DESC, completed_at DESC, wo.created_at DESC";
      break;
    case "created":
      query += " ORDER BY wo.created_at DESC";
      break;
    case "status":
      query += " ORDER BY wo.status ASC, wo.created_at DESC";
      break;
    case "priority":
    default:
      query += " ORDER BY CASE wo.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, wo.created_at DESC";
      break;
  }

  const orders = db.prepare(query).all(...params);
  return NextResponse.json(orders);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;
  const db = getDb();
  const body = await request.json();
  const user = guard.user;
  const id = uuidv4();
  const now = new Date().toISOString();

  const initialStatus = body.status || "submitted";
  const orgId = body.organizationId || "1pwr_lesotho";

  // Symptom is required for corrective / inspection-flagged WOs — the failure
  // record starts from what was observed, not a guessed fix. Scheduled work
  // (services) has no symptom.
  const woType = body.type || "corrective";
  const symptom = String(body.symptom || "").trim();
  if (woType !== "scheduled" && symptom.length < 4) {
    return NextResponse.json(
      {
        error:
          "Describe the symptom observed (what you see/hear/measure — e.g. 'temperature gauge in red after 20 min', 'grinding noise when braking'). A work order starts from an observed symptom.",
        reason: "symptom_required",
      },
      { status: 400 }
    );
  }

  const insertTx = db.transaction(() => {
    const workOrderNumber = allocateWorkOrderNumber(db, orgId);
    db.prepare(`
      INSERT INTO work_orders (id, organization_id, vehicle_id, title, description, type, priority, status, assigned_to, repair_location, third_party_shop, reported_by, remarks, downtime_start, created_at, updated_at, work_order_number, symptom, diagnosis, intervention)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      orgId,
      body.vehicleId,
      body.title,
      body.description || "",
      woType,
      body.priority || "medium",
      initialStatus,
      body.assignedTo || "",
      body.repairLocation || "hq",
      body.thirdPartyShop || "",
      body.reportedBy || "",
      body.remarks || "",
      body.downtimeStart || now,
      now,
      now,
      workOrderNumber,
      symptom,
      String(body.diagnosis || "").trim(),
      String(body.intervention || "").trim()
    );
    return workOrderNumber;
  });
  insertTx();

  // Record initial status in history
  db.prepare(`
    INSERT INTO work_order_status_history (work_order_id, from_status, to_status, changed_by_id, changed_by_name, reason, changed_at)
    VALUES (?, NULL, ?, ?, ?, 'Work order created', ?)
  `).run(id, initialStatus, body.reportedById || "", body.reportedBy || "", now);

  const order = db.prepare(`
    SELECT wo.*, v.code as vehicle_code FROM work_orders wo JOIN vehicles v ON wo.vehicle_id = v.id WHERE wo.id = ?
  `).get(id) as Record<string, unknown>;

  recordMutation(db, {
    entityType: "work_order",
    entityId: id,
    organizationId: orgId,
    action: "create",
    actor: auditActorFrom(user, {
      id: String(body.reportedById || ""),
      name: String(body.reportedBy || ""),
    }),
    after: {
      vehicleId: body.vehicleId,
      title: body.title,
      status: initialStatus,
      priority: body.priority || "medium",
    },
  });

  return NextResponse.json(order, { status: 201 });
}
