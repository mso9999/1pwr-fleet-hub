import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { procurementRecordUrl, type RecoveryGapAction, type WorkOrderSection } from "@/lib/recovery-gap-links";
import { vehicleOperableByOrgSql } from "@/lib/vehicle-org-scope";

type Order = {
  id: string; number: string; currency: string; title: string; status: string;
  priority: string; location: string; diagnosis: string; startedAt: string;
};
type Part = { id: string; quantity: number; unitCost: number | null; status: string };
type Procurement = { ref: string; prNumber?: string; prUrl?: string; amount: number; currency: string; status: string; syncedAt?: string };
type Vehicle = { id: string; code: string; status: string; location: string };
export type RecoveryRow = Vehicle & {
  knownCost: number | null; estimate: number | null; gaps: string[]; gapActions: Record<string, RecoveryGapAction[]>;
  orders: (Order & { procurement: Procurement[] })[];
};

const excludedProcurement = new Set(["rejected", "cancelled", "canceled", "void", "voided", "draft", "superseded"]);
const norm = (v: string | null | undefined) => (v || "").trim().toLowerCase();
const validAmount = (n: number | null) => typeof n === "number" && Number.isFinite(n) && n > 0;
const add = (amount: number) => Math.round(amount * 100) / 100;

export function buildRecoveryRow(
  vehicle: Vehicle, currency: string,
  work: (Order & { parts: Part[]; procurement: Procurement[] })[],
  now: Date,
): RecoveryRow {
  const gapActions: Record<string, RecoveryGapAction[]> = {};
  const gap = (message: string, ...actions: RecoveryGapAction[]) => {
    const before = gapActions[message] || [];
    gapActions[message] = [...before, ...actions.filter((action) =>
      !before.some((previous) => JSON.stringify(previous) === JSON.stringify(action)))];
  };
  const wo = (workOrderId: string, section: WorkOrderSection, label: string, partId?: string): RecoveryGapAction =>
    ({ kind: "workOrder", workOrderId, section, label, ...(partId ? { partId } : {}) });
  const counted = new Map<string, number>();
  if (!work.length) gap("No open work order; confirm what is preventing return.",
    { kind: "createWorkOrder", vehicleId: vehicle.id, label: "Create work order" });
  if (vehicle.status === "diagnosis") gap("Diagnosis not complete.",
    ...work.map((order) => wo(order.id, "diagnosis", `Record diagnosis · ${order.number || order.title}`)),
    { kind: "vehicle", vehicleId: vehicle.id, label: "Review vehicle status" });
  const orders = work.map(({ parts, procurement, ...order }) => {
    const stage = norm(order.status);
    const ref = order.number || order.title || order.id;
    const eligible = procurement.filter((p) => !excludedProcurement.has(norm(p.status)));
    const existingPr = (p: Procurement): RecoveryGapAction[] => {
      if (!p.prNumber) return [];
      const recordUrl = procurementRecordUrl(p.prUrl);
      return [{ kind: "purchaseRequest", prNumber: p.prNumber, recordUrl,
        label: recordUrl ? `Open ${p.prNumber} in PR` : `Find ${p.prNumber} in PR` }];
    };
    const requestPrice: RecoveryGapAction[] = eligible.length > 0
      ? [...eligible.flatMap(existingPr), wo(order.id, "procurement", "Review the existing PR/PO before creating another")]
      : [{ kind: "createPurchaseRequest", workOrderId: order.id, label: "Open a new PR" }];
    for (const p of eligible) {
      const actions = [...existingPr(p), wo(order.id, "procurement", `Review PR/PO links · ${ref}`)];
      if (!validAmount(p.amount)) gap(`${p.ref}: amount missing.`, ...actions);
      else if (p.currency !== currency) gap(`${p.ref}: ${p.currency || "currency unknown"}; confirm a ${currency} amount.`, ...actions);
      else {
        const key = p.ref.trim().toUpperCase();
        const previous = counted.get(key);
        if (previous !== undefined && previous !== p.amount) gap(`${p.ref}: conflicting amounts on linked records.`, ...actions);
        counted.set(key, Math.max(previous || 0, p.amount));
      }
      if (p.syncedAt) {
        const parsed = Date.parse(p.syncedAt.includes("T") ? p.syncedAt : p.syncedAt.replace(" ", "T") + "Z");
        if (!Number.isFinite(parsed) || now.getTime() - parsed > 2 * 86400000) gap(`${p.ref}: PR sync older than 48 hours or unknown.`, ...actions);
      }
    }
    const outstanding = parts.filter((p) => norm(p.status) !== "received");
    const unpriced = outstanding.filter((p) => !validAmount(p.unitCost) || !validAmount(p.quantity));
    if (unpriced.length) {
      gap(`${ref}: one or more outstanding parts have no price or quantity.`, ...requestPrice,
        ...unpriced.map((p, index) => wo(order.id, "parts", unpriced.length === 1 ? "Edit part cost" : `Edit unpriced part ${index + 1}`, p.id)));
    }
    if (eligible.length && outstanding.some((p) => validAmount(p.unitCost))) {
      // WO parts and purchase requests do not have a line-by-line coverage mapping.
      gap(`${ref}: verify which outstanding parts the linked procurement covers.`, wo(order.id, "parts", "Review outstanding parts"), wo(order.id, "procurement", "Review linked procurement"));
    }
    if (!eligible.length) {
      const estimate = outstanding.reduce((sum, p) => validAmount(p.unitCost) && validAmount(p.quantity) ? sum + p.quantity * p.unitCost! : sum, 0);
      if (estimate > 0 && order.currency === currency) counted.set(`parts:${order.id}`, estimate);
      else if (estimate > 0) gap(`${ref}: WO parts are in ${order.currency}, not ${currency}.`, wo(order.id, "parts", "Review work order currency"));
      else gap(`${ref}: no usable cost for open work.`, ...requestPrice, wo(order.id, "procurement", "Link an existing PR or quote"));
    }
    if (["3rdparty", "third-party"].includes(norm(order.location)) && !eligible.length) gap(`${ref}: external repair quote is missing.`, ...requestPrice, wo(order.id, "procurement", "Link an existing repair quote"));
    if (stage === "submitted") gap(`${ref}: work scope is not yet confirmed.`, wo(order.id, "diagnosis", "Review diagnosis"), wo(order.id, "status", "Confirm work order status"));
    return { ...order, procurement };
  });
  const knownCost = counted.size ? add([...counted.values()].reduce((sum, amount) => sum + amount, 0)) : null;
  return { ...vehicle, knownCost, estimate: Object.keys(gapActions).length === 0 ? knownCost : null, gaps: Object.keys(gapActions), gapActions, orders };
}

export function compareRecovery(a: RecoveryRow, b: RecoveryRow): number {
  return (a.estimate ?? Infinity) - (b.estimate ?? Infinity) || a.code.localeCompare(b.code) || a.id.localeCompare(b.id);
}

export function loadRecovery(db: Database.Database, orgId: string, now = new Date()) {
  const org = db.prepare("SELECT id, name, country, upper(currency) AS currency FROM organizations WHERE id = ? AND active = 1")
    .get(orgId) as { id: string; name: string; country: string; currency: string } | undefined;
  if (!org) return null;
  const scope = vehicleOperableByOrgSql(orgId, "v");
  const vehicles = db.prepare(`SELECT v.id, v.code, v.status, v.current_location AS location FROM vehicles v
    WHERE ${scope.sql} AND coalesce(v.is_synthetic, 0) = 0
    AND v.status IN ('diagnosis','maintenance-hq','maintenance-3rdparty','awaiting-parts','grounded')
    ORDER BY v.id`).all(...scope.params) as Vehicle[];
  const orders = db.prepare(`SELECT wo.id, wo.work_order_number AS number, upper(o.currency) AS currency, wo.title,
    wo.status, wo.priority, wo.repair_location AS location, substr(coalesce(wo.diagnosis,''),1,500) AS diagnosis,
    wo.downtime_start AS startedAt FROM work_orders wo JOIN organizations o ON o.id=wo.organization_id
    WHERE wo.vehicle_id = ? AND wo.status NOT IN ('completed','validated','closed','cancelled','rejected')
    ORDER BY wo.id`);
  const parts = db.prepare("SELECT id, quantity, unit_cost AS unitCost, pr_status AS status FROM parts WHERE work_order_id = ? ORDER BY id");
  // Prefer the canonical synced PR by reference; the manual link is a fallback, not an additional cost.
  const links = db.prepare(`WITH candidates AS (
    SELECT upper(trim(l.pr_number)) AS pr, upper(trim(l.po_number)) AS po,
           l.amount, upper(l.currency) AS currency, l.status, l.id, wo.vehicle_id, l.work_order_id, l.pr_system_url
      FROM work_order_po_links l JOIN work_orders wo ON wo.id = l.work_order_id WHERE l.work_order_id = ?
  )
  SELECT CASE WHEN c.pr != '' THEN c.pr WHEN c.po != '' THEN c.po ELSE 'WO link ' || c.id END AS ref,
         coalesce(p.approved_amount, c.amount) AS amount, coalesce(upper(p.currency), c.currency) AS currency,
         coalesce(p.pr_status,c.status) AS status, p.last_synced_at AS syncedAt, c.pr AS prNumber, c.pr_system_url AS prUrl
    FROM candidates c LEFT JOIN pr_cost_cache p ON upper(trim(p.pr_number)) = c.pr AND c.pr != ''
      AND (p.work_order_id = c.work_order_id OR p.vehicle_id = c.vehicle_id)
  UNION ALL
  SELECT upper(trim(p.pr_number)), p.approved_amount, upper(p.currency), p.pr_status, p.last_synced_at, upper(trim(p.pr_number)), NULL
    FROM pr_cost_cache p WHERE p.work_order_id = ?
    AND NOT EXISTS (SELECT 1 FROM candidates c WHERE c.pr = upper(trim(p.pr_number)))
  ORDER BY 1, 2, 3, 4`);
  const rows = vehicles.map((v) => buildRecoveryRow(v, org.currency, (orders.all(v.id) as Order[]).map((o) => ({
    ...o, parts: parts.all(o.id) as Part[], procurement: links.all(o.id, o.id) as Procurement[],
  })), now)).sort(compareRecovery);

  // A PR shared across vehicles cannot be apportioned reliably. Never present both vehicles as independently priced.
  const owners = new Map<string, Set<string>>();
  for (const row of rows) for (const order of row.orders) for (const p of order.procurement) {
    if (excludedProcurement.has(norm(p.status)) || p.ref.startsWith("WO link ")) continue;
    const ids = owners.get(p.ref) || new Set<string>();
    ids.add(row.id);
    owners.set(p.ref, ids);
  }
  for (const row of rows) {
    const shared = [...new Set(row.orders.flatMap((order) => order.procurement.map((p) => p.ref)))]
      .filter((ref) => (owners.get(ref)?.size ?? 0) > 1);
    if (shared.length) {
      const description = `Shared procurement (${shared.join(", ")}); allocation by vehicle is unknown.`;
      row.gaps.push(description);
      row.gapActions[description] = row.orders.filter((order) => order.procurement.some((p) => shared.includes(p.ref)))
        .map((order) => ({ kind: "workOrder", workOrderId: order.id, section: "procurement",
          label: `Review allocation · ${order.number || order.title}` }));
      row.estimate = null;
      row.knownCost = null;
    }
  }
  rows.sort(compareRecovery);
  // Sync timestamps alone do not change the cost basis; stale/invalid evidence changes the gaps and therefore the basis.
  const basis = createHash("sha256").update(JSON.stringify({ org, rows }, (key, value) =>
    key === "syncedAt" || key === "gapActions" || key === "prNumber" || key === "prUrl" ? undefined : value)).digest("hex");
  return { org, rows, basis };
}

export type RecoveryReview = { sitrepReference: string; adjustments: { vehicleId: string; reason: string }[] };
export function parseRecoveryReview(raw: unknown, liveIds: Set<string>): RecoveryReview | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Record<string, unknown>;
  const sitrepReference = typeof input.sitrepReference === "string" ? input.sitrepReference.trim() : "";
  if (!/^[A-Za-z0-9_.:-]{4,100}$/.test(sitrepReference) || !Array.isArray(input.adjustments) ||
      input.adjustments.length > Math.min(20, liveIds.size)) return null;
  const adjustments: RecoveryReview["adjustments"] = [];
  const unique = new Set<string>();
  for (const entry of input.adjustments) {
    const id = entry?.vehicleId;
    const reason = typeof entry?.reason === "string" ? entry.reason.trim() : "";
    if (typeof id !== "string" || !liveIds.has(id) || unique.has(id) || reason.length < 16 || reason.length > 500) return null;
    unique.add(id);
    adjustments.push({ vehicleId: id, reason });
  }
  return { sitrepReference, adjustments };
}
