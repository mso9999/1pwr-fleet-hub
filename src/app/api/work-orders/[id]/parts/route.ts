import { NextRequest, NextResponse } from "next/server";
import { v4 as uuidv4 } from "uuid";
import { getDb } from "@/lib/db";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { recalcPartsCost, updateWorkOrderPartPricing } from "@/lib/work-order-part-pricing";
import { canAdvanceWorkOrderStatus } from "@/lib/fleet-roles";

/**
 * POST /api/work-orders/[id]/parts — add a part line to a work order.
 * DELETE /api/work-orders/[id]/parts?partId=... — remove a part line.
 *
 * Fleet department (or superadmin) only — same gate as status transitions.
 * On any change, work_orders.parts_cost is recalculated from all part lines.
 */

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const { id } = await params;
  const user = await getVerifiedFleetUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!canAdvanceWorkOrderStatus(user.role, user.department)) {
    return NextResponse.json(
      { error: "Only Fleet department (or superadmin) may add parts." },
      { status: 403 }
    );
  }
  const body = (await request.json()) as Record<string, unknown>;
  const description = String(body.description || "").trim();
  if (!description) {
    return NextResponse.json({ error: "description is required" }, { status: 400 });
  }
  const quantity = Math.max(1, parseInt(String(body.quantity ?? "1"), 10) || 1);
  const unitCost = Number(body.unitCost ?? body.unit_cost ?? 0) || 0;
  const supplier = String(body.supplier || "").trim();
  const prStatus = String(body.prStatus || body.pr_status || "needed").trim().toLowerCase();
  const deliveryEta = String(body.deliveryEta || body.delivery_eta || "").trim();
  const db = getDb();

  const wo = db.prepare("SELECT id, organization_id FROM work_orders WHERE id = ?").get(id) as { id: string; organization_id: string } | undefined;
  if (!wo) {
    return NextResponse.json({ error: "Work order not found" }, { status: 404 });
  }

  const partId = uuidv4();
  db.prepare(
    `INSERT INTO parts (id, work_order_id, description, quantity, unit_cost, supplier, pr_status, delivery_eta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(partId, id, description, quantity, unitCost, supplier, prStatus, deliveryEta);
  recalcPartsCost(db, id);
  return NextResponse.json({ id: partId }, { status: 201 });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const { id } = await params;
  const user = await getVerifiedFleetUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!canAdvanceWorkOrderStatus(user.role, user.department)) {
    return NextResponse.json(
      { error: "Only Fleet department (or superadmin) may remove parts." },
      { status: 403 }
    );
  }
  const partId = request.nextUrl.searchParams.get("partId") || "";
  if (!partId) {
    return NextResponse.json({ error: "partId query param is required" }, { status: 400 });
  }
  const db = getDb();
  const result = db.prepare("DELETE FROM parts WHERE id = ? AND work_order_id = ?").run(partId, id);
  if (result.changes === 0) {
    return NextResponse.json({ error: "Part not found for this work order" }, { status: 404 });
  }
  recalcPartsCost(db, id);
  return NextResponse.json({ ok: true });
}


/** Correct the existing part line, rather than creating another part. */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const { id } = await params;
  const user = await getVerifiedFleetUser(request);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!canAdvanceWorkOrderStatus(user.role, user.department)) {
    return NextResponse.json({ error: "Only Fleet department (or superadmin) may change part costs." }, { status: 403 });
  }
  const payload: unknown = await request.json().catch(() => null);
  if (!payload || typeof payload !== "object") return NextResponse.json({ error: "Invalid part details." }, { status: 400 });
  const body = payload as Record<string, unknown>;
  const quantity = body.quantity;
  const unitCost = body.unitCost;
  if (typeof body.partId !== "string" || !body.partId ||
      typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 ||
      typeof unitCost !== "number" || !Number.isFinite(unitCost) || unitCost < 0 ||
      !Number.isSafeInteger(Math.round(unitCost * 100))) {
    return NextResponse.json({ error: "Enter a whole quantity and a valid non-negative unit cost." }, { status: 400 });
  }
  const outcome = updateWorkOrderPartPricing(getDb(), user, id, body.partId, quantity, unitCost);
  return "error" in outcome
    ? NextResponse.json({ error: outcome.error }, { status: outcome.status })
    : NextResponse.json({ ok: true });
}
