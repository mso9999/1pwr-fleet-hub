import { defaultCurrencyForOrg } from "@/lib/org-currency";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { canAdvanceWorkOrderStatus } from "@/lib/fleet-roles";
import { WORK_ORDER_VALID_TRANSITIONS } from "@/lib/work-order-transitions";
import { laborGateForCompletion } from "@/lib/work-order-completion";
import { recordMutation } from "@/lib/record-mutation-log";
import { auditActorFrom } from "@/lib/mutation-audit";
import { cachePRStatusForWorkOrder } from "@/lib/firestore-sync";
import { requireFleetUser } from "@/lib/api-guard";

function workOrderAudit(r: Record<string, unknown>): Record<string, unknown> {
  return {
    status: r.status,
    title: r.title,
    priority: r.priority,
    vehicle_id: r.vehicle_id,
    assigned_to: r.assigned_to,
    repair_location: r.repair_location,
    downtime_end: r.downtime_end,
  };
}

interface WORow {
  id: string;
  status: string;
  closing_inspection_id: string | null;
  [key: string]: unknown;
}

const PR_CACHE_MAX_AGE_MS = 60 * 60 * 1000;

function prCacheIsStale(
  db: ReturnType<typeof getDb>,
  prNumbers: string[]
): boolean {
  const placeholders = prNumbers.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT pr_number, last_synced_at, pr_created_at FROM pr_cost_cache WHERE pr_number IN (${placeholders})`
    )
    .all(...prNumbers) as Array<{
      pr_number?: string | null;
      last_synced_at?: string | null;
      pr_created_at?: string | null;
    }>;
  const byNumber = new Map(rows.map((r) => [String(r.pr_number || ""), r]));
  const cutoff = Date.now() - PR_CACHE_MAX_AGE_MS;
  return prNumbers.some((n) => {
    const row = byNumber.get(n);
    if (!row) return true;
    if (!String(row.pr_created_at || "").trim()) return true;
    const synced = Date.parse(String(row.last_synced_at || "").replace(" ", "T") + "Z");
    return !Number.isFinite(synced) || synced < cutoff;
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;

  const { id } = await params;
  const db = getDb();

  const wo = db.prepare(`
    SELECT wo.*, v.code as vehicle_code, v.make as vehicle_make, v.model as vehicle_model
    FROM work_orders wo
    JOIN vehicles v ON wo.vehicle_id = v.id
    WHERE wo.id = ?
  `).get(id) as WORow | undefined;

  if (!wo) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // Calculate days open
  const start = new Date(wo.downtime_start as string);
  const end = wo.downtime_end ? new Date(wo.downtime_end as string) : new Date();
  const daysOpen = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)));

  // Fetch related data
  const statusHistory = db.prepare(
    "SELECT * FROM work_order_status_history WHERE work_order_id = ? ORDER BY changed_at ASC"
  ).all(id);

  const labor = db.prepare(
    "SELECT * FROM work_order_labor WHERE work_order_id = ? ORDER BY work_date DESC"
  ).all(id);

  const poLinks = db.prepare(
    "SELECT * FROM work_order_po_links WHERE work_order_id = ? ORDER BY created_at DESC"
  ).all(id);

  const parts = db.prepare(
    "SELECT * FROM parts WHERE work_order_id = ? ORDER BY rowid"
  ).all(id);

  // Surface Firestore-synced PR approval status (pr_cost_cache) keyed by
  // pr_number so the UI can render the live PR status next to each PO link
  // and an "Open in PR" deep link.
  const prNumbers = (poLinks as Array<{ pr_number?: string | null }>)
    .map((p) => String(p.pr_number || "").trim())
    .filter(Boolean);
  if (prNumbers.length > 0 && prCacheIsStale(db, prNumbers)) {
    await cachePRStatusForWorkOrder(id);
  }
  let prCacheByNumber: Record<string, {
    pr_status?: string | null;
    approved_amount?: number | null;
    currency?: string | null;
    description?: string | null;
    pr_created_at?: string | null;
    status_changed_at?: string | null;
  }> = {};
  if (prNumbers.length > 0) {
    const placeholders = prNumbers.map(() => "?").join(", ");
    const cacheRows = db
      .prepare(`SELECT * FROM pr_cost_cache WHERE pr_number IN (${placeholders})`)
      .all(...prNumbers) as Array<{
        pr_number?: string | null;
        pr_status?: string | null;
        approved_amount?: number | null;
        currency?: string | null;
        description?: string | null;
        pr_created_at?: string | null;
        status_changed_at?: string | null;
      }>;
    prCacheByNumber = {};
    for (const c of cacheRows) {
      if (c.pr_number) {
        prCacheByNumber[String(c.pr_number)] = {
          pr_status: c.pr_status,
          approved_amount: c.approved_amount,
          currency: c.currency,
          description: c.description,
          pr_created_at: c.pr_created_at,
          status_changed_at: c.status_changed_at,
        };
      }
    }
  }

  return NextResponse.json({
    ...wo,
    days_open: daysOpen,
    work_order_currency: defaultCurrencyForOrg(db, String(wo.organization_id || "")),
    status_history: statusHistory,
    labor,
    po_links: poLinks,
    parts,
    pr_cache_by_number: prCacheByNumber,
    pr_system_base_url: process.env.PR_SYSTEM_BASE_URL || "https://pr.1pwrafrica.com",
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;
  const { id } = await params;
  const db = getDb();
  const body = await request.json();
  const now = new Date().toISOString();
  const user = guard.user;

  const existing = db.prepare("SELECT * FROM work_orders WHERE id = ?").get(id) as WORow | undefined;
  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const beforeSnap = workOrderAudit(existing as Record<string, unknown>);

  // Status transition validation (+ auth: Fleet team department or superadmin)
  if (body.status && body.status !== existing.status) {
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!canAdvanceWorkOrderStatus(user.role, user.department)) {
      return NextResponse.json(
        {
          error:
            "Only users with a Fleet team department in People Resources (or superadmins) may change work order status.",
        },
        { status: 403 }
      );
    }

    const allowed = WORK_ORDER_VALID_TRANSITIONS[existing.status as string] || [];
    if (!allowed.includes(body.status)) {
      return NextResponse.json(
        { error: `Cannot transition from '${existing.status}' to '${body.status}'. Allowed: ${allowed.join(", ") || "none"}` },
        { status: 400 }
      );
    }

    // Close requires inspection
    if (body.status === "closed") {
      const inspectionId = body.closingInspectionId || existing.closing_inspection_id;
      if (!inspectionId) {
        return NextResponse.json(
          { error: "Closing a work order requires a closing inspection. Provide closingInspectionId." },
          { status: 400 }
        );
      }
      // Verify inspection exists
      const insp = db.prepare("SELECT id FROM inspections WHERE id = ?").get(inspectionId);
      if (!insp) {
        return NextResponse.json(
          { error: "Closing inspection not found." },
          { status: 400 }
        );
      }
    }

    // Labor-capture gate (2026-08-21): completing a work order requires logged
    // effort — see lib/work-order-completion.ts.
    if (body.status === "completed") {
      const gate = laborGateForCompletion(db, existing as { id: string; repair_location?: string | null });
      if (!gate.ok) {
        return NextResponse.json(
          { error: gate.reason, reason: "labor_required" },
          { status: 400 }
        );
      }
    }

    // Set downtime_end on completion/close
    if (["completed", "closed"].includes(body.status) && !body.downtimeEnd) {
      body.downtimeEnd = now;
    }

    // Record status history
    db.prepare(`
      INSERT INTO work_order_status_history (work_order_id, from_status, to_status, changed_by_id, changed_by_name, reason, changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, existing.status, body.status, body.changedById || "", body.changedByName || "", body.reason || "", now);
  }

  const allowedFields: Record<string, string> = {
    title: "title",
    description: "description",
    symptom: "symptom",
    diagnosis: "diagnosis",
    intervention: "intervention",
    type: "type",
    priority: "priority",
    status: "status",
    assignedTo: "assigned_to",
    repairLocation: "repair_location",
    thirdPartyShop: "third_party_shop",
    validatedBy: "validated_by",
    closingInspectionId: "closing_inspection_id",
    remarks: "remarks",
    downtimeEnd: "downtime_end",
    partsCost: "parts_cost",
    labourCost: "labour_cost",
    thirdPartyCost: "third_party_cost",
    // 3rd-party tracking (Phase 3)
    thirdPartyQuoteAmount: "third_party_quote_amount",
    thirdPartyInvoiceNumber: "third_party_invoice_number",
    thirdPartyInvoiceAmount: "third_party_invoice_amount",
    thirdPartyDeliveryDate: "third_party_delivery_date",
    thirdPartyQualityNotes: "third_party_quality_notes",
  };

  const fields: string[] = [];
  const values: unknown[] = [];

  for (const [jsKey, dbCol] of Object.entries(allowedFields)) {
    if (body[jsKey] !== undefined) {
      fields.push(`${dbCol} = ?`);
      values.push(body[jsKey]);
    }
  }

  if (fields.length === 0) {
    return NextResponse.json({ error: "No fields to update" }, { status: 400 });
  }

  fields.push("updated_at = ?");
  values.push(now);
  values.push(id);

  db.prepare(`UPDATE work_orders SET ${fields.join(", ")} WHERE id = ?`).run(...values);

  // Recalculate costs from labor + parts + PO links
  recalculateCosts(db, id);

  const updated = db.prepare(`
    SELECT wo.*, v.code as vehicle_code, v.make as vehicle_make, v.model as vehicle_model
    FROM work_orders wo JOIN vehicles v ON wo.vehicle_id = v.id WHERE wo.id = ?
  `).get(id) as Record<string, unknown>;

  recordMutation(db, {
    entityType: "work_order",
    entityId: id,
    organizationId: String(existing.organization_id ?? ""),
    action: "update",
    actor: auditActorFrom(user, {
      id: String(body.changedById || ""),
      name: String(body.changedByName || ""),
    }),
    before: beforeSnap,
    after: workOrderAudit(updated),
    reason: typeof body.reason === "string" ? body.reason : "",
  });

  return NextResponse.json(updated);
}

function recalculateCosts(db: ReturnType<typeof getDb>, woId: string): void {
  const laborSum = db.prepare(
    "SELECT COALESCE(SUM(hours), 0) as total_hours, COALESCE(SUM(hours * rate_per_hour), 0) as total_cost FROM work_order_labor WHERE work_order_id = ?"
  ).get(woId) as { total_hours: number; total_cost: number };

  const partsSum = db.prepare(
    "SELECT COALESCE(SUM(quantity * COALESCE(unit_cost, 0)), 0) as total FROM parts WHERE work_order_id = ?"
  ).get(woId) as { total: number };

  const poSum = db.prepare(
    "SELECT COALESCE(SUM(amount), 0) as total FROM work_order_po_links WHERE work_order_id = ?"
  ).get(woId) as { total: number };

  const totalCost = partsSum.total + laborSum.total_cost + poSum.total;

  db.prepare(`
    UPDATE work_orders SET total_labour_hours = ?, parts_cost = ?, labour_cost = ?, third_party_cost = ?, total_cost = ?, updated_at = ?
    WHERE id = ?
  `).run(laborSum.total_hours, partsSum.total, laborSum.total_cost, poSum.total, totalCost, new Date().toISOString(), woId);
}
