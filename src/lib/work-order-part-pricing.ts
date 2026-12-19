import type Database from "better-sqlite3";
import { recordMutation } from "@/lib/record-mutation-log";
import { auditActorFrom } from "@/lib/mutation-audit";
import { canAdvanceWorkOrderStatus } from "@/lib/fleet-roles";

export function recalcPartsCost(db: Database.Database, workOrderId: string): void {
  const row = db
    .prepare("SELECT COALESCE(SUM(quantity * unit_cost), 0) AS sum FROM parts WHERE work_order_id = ?")
    .get(workOrderId) as { sum: number };
  const partsCost = Number(row.sum ?? 0);
  db.prepare(
    `UPDATE work_orders
     SET parts_cost = ?,
         total_cost = (? + COALESCE(labour_cost, 0) + COALESCE(third_party_cost, 0)),
         updated_at = datetime('now')
     WHERE id = ?`
  ).run(partsCost, partsCost, workOrderId);
}

type PricingResult = { status: 200; ok: true } | { status: 403 | 404 | 409; error: string };

/** Existing line correction; do not add part lines or modify closed work orders. */
export function updateWorkOrderPartPricing(
  db: Database.Database,
  user: { id: string; role: string; organizationId: string; name?: string; department?: string },
  id: string, partId: string, quantity: number, unitCost: number,
): PricingResult {
  if (!canAdvanceWorkOrderStatus(user.role, user.department)) {
    return { status: 403, error: "Only Fleet department (or superadmin) may change part costs." };
  }
  return db.transaction((): PricingResult => {
    const before = db.prepare(`SELECT p.id, p.quantity, p.unit_cost, w.organization_id, w.status
      FROM parts p JOIN work_orders w ON w.id = p.work_order_id WHERE p.id = ? AND w.id = ?`)
      .get(partId, id) as { id: string; quantity: number; unit_cost: number | null; organization_id: string; status: string } | undefined;
    if (!before) return { status: 404, error: "Part not found for this work order." };
    if (user.organizationId !== before.organization_id && user.role.toLowerCase() !== "superadmin") {
      return { status: 403, error: "Only the work order's country team can change its costs." };
    }
    if (["completed", "closed", "cancelled", "rejected", "validated"].includes(before.status)) {
      return { status: 409, error: "This work order is no longer open." };
    }
    const price = Math.round(unitCost * 100) / 100;
    db.prepare("UPDATE parts SET quantity = ?, unit_cost = ? WHERE id = ? AND work_order_id = ?")
      .run(quantity, price, before.id, id);
    recalcPartsCost(db, id);
    recordMutation(db, {
      entityType: "work_order", entityId: id, organizationId: before.organization_id, action: "update",
      actor: auditActorFrom(user), reason: "Corrected work order part quantity or unit cost",
      before: { partId: before.id, quantity: before.quantity, unitCost: before.unit_cost },
      after: { partId: before.id, quantity, unitCost: price },
    });
    return { status: 200, ok: true };
  }).immediate();
}
