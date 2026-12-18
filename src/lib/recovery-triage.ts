import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { vehicleOperableByOrgSql } from "@/lib/vehicle-org-scope";

type Order = {
  id: string; number: string; currency: string; title: string; status: string;
  priority: string; location: string; diagnosis: string; startedAt: string;
};
type Part = { quantity: number; unitCost: number | null; status: string };
type Procurement = { ref: string; amount: number; currency: string; status: string; syncedAt?: string };
type Vehicle = { id: string; code: string; status: string; location: string };
export type RecoveryRow = Vehicle & {
  knownCost: number | null; estimate: number | null; gaps: string[];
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
  const gaps = new Set<string>();
  const counted = new Map<string, number>();
  if (!work.length) gaps.add("No open work order; confirm what is preventing return.");
  if (vehicle.status === "diagnosis") gaps.add("Diagnosis not complete.");
  const orders = work.map(({ parts, procurement, ...order }) => {
    const stage = norm(order.status);
    const ref = order.number || order.title || order.id;
    const eligible = procurement.filter((p) => !excludedProcurement.has(norm(p.status)));
    for (const p of eligible) {
      if (!validAmount(p.amount)) gaps.add(`${p.ref}: amount missing.`);
      else if (p.currency !== currency) gaps.add(`${p.ref}: ${p.currency || "currency unknown"}; confirm a ${currency} amount.`);
      else {
        const key = p.ref.trim().toUpperCase();
        const previous = counted.get(key);
        if (previous !== undefined && previous !== p.amount) gaps.add(`${p.ref}: conflicting amounts on linked records.`);
        counted.set(key, Math.max(previous || 0, p.amount));
      }
      if (p.syncedAt) {
        const parsed = Date.parse(p.syncedAt.includes("T") ? p.syncedAt : p.syncedAt.replace(" ", "T") + "Z");
        if (!Number.isFinite(parsed) || now.getTime() - parsed > 2 * 86400000) gaps.add(`${p.ref}: PR sync older than 48 hours or unknown.`);
      }
    }
    const outstanding = parts.filter((p) => norm(p.status) !== "received");
    if (outstanding.some((p) => !validAmount(p.unitCost) || !validAmount(p.quantity))) {
      gaps.add(`${ref}: one or more outstanding parts have no price or quantity.`);
    }
    if (eligible.length && outstanding.some((p) => validAmount(p.unitCost))) {
      // WO parts and purchase requests do not have a line-by-line coverage mapping.
      gaps.add(`${ref}: verify which outstanding parts the linked procurement covers.`);
    }
    if (!eligible.length) {
      const estimate = outstanding.reduce((sum, p) => validAmount(p.unitCost) && validAmount(p.quantity) ? sum + p.quantity * p.unitCost! : sum, 0);
      if (estimate > 0 && order.currency === currency) counted.set(`parts:${order.id}`, estimate);
      else if (estimate > 0) gaps.add(`${ref}: WO parts are in ${order.currency}, not ${currency}.`);
      else gaps.add(`${ref}: no usable cost for open work.`);
    }
    if (["3rdparty", "third-party"].includes(norm(order.location)) && !eligible.length) gaps.add(`${ref}: external repair quote is missing.`);
    if (stage === "submitted") gaps.add(`${ref}: work scope is not yet confirmed.`);
    return { ...order, procurement };
  });
  const knownCost = counted.size ? add([...counted.values()].reduce((sum, amount) => sum + amount, 0)) : null;
  return { ...vehicle, knownCost, estimate: gaps.size === 0 ? knownCost : null, gaps: [...gaps], orders };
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
  const parts = db.prepare("SELECT quantity, unit_cost AS unitCost, pr_status AS status FROM parts WHERE work_order_id = ? ORDER BY id");
  // Prefer the canonical synced PR by reference; the manual link is a fallback, not an additional cost.
  const links = db.prepare(`WITH candidates AS (
    SELECT upper(trim(l.pr_number)) AS pr, upper(trim(l.po_number)) AS po,
           l.amount, upper(l.currency) AS currency, l.status, l.id, wo.vehicle_id, l.work_order_id
      FROM work_order_po_links l JOIN work_orders wo ON wo.id = l.work_order_id WHERE l.work_order_id = ?
  )
  SELECT CASE WHEN c.pr != '' THEN c.pr WHEN c.po != '' THEN c.po ELSE 'WO link ' || c.id END AS ref,
         coalesce(p.approved_amount, c.amount) AS amount, coalesce(upper(p.currency), c.currency) AS currency,
         coalesce(p.pr_status,c.status) AS status, p.last_synced_at AS syncedAt
    FROM candidates c LEFT JOIN pr_cost_cache p ON upper(trim(p.pr_number)) = c.pr AND c.pr != ''
      AND (p.work_order_id = c.work_order_id OR p.vehicle_id = c.vehicle_id)
  UNION ALL
  SELECT upper(trim(p.pr_number)), p.approved_amount, upper(p.currency), p.pr_status, p.last_synced_at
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
      row.gaps.push(`Shared procurement (${shared.join(", ")}); allocation by vehicle is unknown.`);
      row.estimate = null;
      row.knownCost = null;
    }
  }
  rows.sort(compareRecovery);
  // Sync timestamps alone do not change the cost basis; stale/invalid evidence changes the gaps and therefore the basis.
  const basis = createHash("sha256").update(JSON.stringify({ org, rows }, (key, value) =>
    key === "syncedAt" ? undefined : value)).digest("hex");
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
