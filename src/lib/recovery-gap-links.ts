/** Route contract shared by recovery triage and the work order page. */
export type WorkOrderSection = "status" | "diagnosis" | "parts" | "procurement";

export type RecoveryGapAction =
  | { label: string; kind: "workOrder"; workOrderId: string; section: WorkOrderSection; partId?: string }
  | { label: string; kind: "createWorkOrder"; vehicleId: string }
  | { label: string; kind: "vehicle"; vehicleId: string }
  | { label: string; kind: "createPurchaseRequest"; workOrderId: string }
  | { label: string; kind: "purchaseRequest"; prNumber: string; recordUrl?: string };

export function parseWorkOrderSection(value: string | null): WorkOrderSection | null {
  return value === "status" || value === "diagnosis" || value === "parts" || value === "procurement" ? value : null;
}

/** Only explicit PR record links on the canonical procurement host are accepted. */
export function procurementRecordUrl(raw: string | null | undefined): string | undefined {
  try {
    const url = new URL(raw || "");
    if (url.origin === "https://pr.1pwrafrica.com" && !url.username && !url.password &&
        /^\/pr\/[A-Za-z0-9_-]+(?:\/edit)?$/.test(url.pathname) &&
        !["/pr/new", "/pr/list"].includes(url.pathname)) return url.origin + url.pathname;
  } catch { /* fall back to the PR list */ }
  return undefined;
}

export function recoveryGapHref(action: RecoveryGapAction): string {
  switch (action.kind) {
    case "workOrder": {
      const query = new URLSearchParams({ open: action.workOrderId, section: action.section });
      if (action.partId) query.set("part", action.partId);
      return `/work-orders?${query}`;
    }
    case "createWorkOrder":
      return `/work-orders?${new URLSearchParams({ new: "1", vehicleId: action.vehicleId })}`;
    case "vehicle":
      return `/vehicles/${encodeURIComponent(action.vehicleId)}`;
    case "createPurchaseRequest":
      return `https://pr.1pwrafrica.com/pr/new?${new URLSearchParams({ fleetWorkOrderId: action.workOrderId })}`;
    case "purchaseRequest":
      return procurementRecordUrl(action.recordUrl) || "https://pr.1pwrafrica.com/pr/list";
  }
}
