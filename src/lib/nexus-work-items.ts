/**
 * Nexus My Work provider (contract: nexus-portal packages/nexus-contracts, schemaVersion 1;
 * office-infra docs/nexus-overhaul/03-contracts.md §1). Pure, client-safe, no DB imports.
 *
 * Built on buildMissionTileGroups so a mission appears in My Work exactly when it
 * counts on the /vehicle-requests tiles. Read-only: nothing here changes a mission.
 */
import { buildMissionTileGroups, isAwaitingDecision, type TileMission } from "@/lib/request-tiles";

/** Copy of the Nexus WorkItem contract (schemaVersion 1). Keep in step with nexus-contracts. */
export type NexusWorkItem = {
  id: string; source: "fm"; kind: string; label: string; state: string;
  stateClass: "open" | "waiting" | "blocked" | "completed" | "unknown";
  priority: "urgent" | "high" | "normal" | "low" | "unknown";
  dueAt: string | null; updatedAt: string; nextOwnerLabel: string | null; blockerLabel: string | null;
  destination: { toolId: "fm"; destinationId: string; recordId?: string };
  allowedActions: string[];
};

export type FleetWorkMission = TileMission & {
  title?: string | null; destination?: string | null; departure_date?: string | null;
  updated_at?: string | null; organization_id?: string | null;
};

export const NEXUS_WORK_ITEM_LIMIT = 500;

/** SQLite datetime('now') is UTC "YYYY-MM-DD HH:MM:SS"; dates are "YYYY-MM-DD". */
export function sqliteToIso(value: string | null | undefined): string | null {
  const v = String(value || "").trim();
  if (!v) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00Z` : /Z|[+-]\d{2}:?\d{2}$/.test(v) ? v.replace(" ", "T") : `${v.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function item(m: FleetWorkMission, kind: string, stateClass: NexusWorkItem["stateClass"], nextOwner: string | null): NexusWorkItem {
  const label = String(m.title || m.destination || "Mission").trim() || "Mission";
  return {
    id: `fm/mission/${m.id}`, source: "fm", kind,
    label: label.length > 200 ? `${label.slice(0, 197)}...` : label,
    state: String(m.approval_status || "pending").toLowerCase(),
    stateClass, priority: "normal",
    dueAt: sqliteToIso(m.departure_date),
    updatedAt: sqliteToIso(m.updated_at) || sqliteToIso(m.created_at) || new Date(0).toISOString(),
    nextOwnerLabel: nextOwner, blockerLabel: null,
    destination: { toolId: "fm", destinationId: "mission", recordId: m.id },
    allowedActions: ["open"],
  };
}

/**
 * - pendingForApprover / approvedOrg must already be limited to orgs where the caller
 *   holds the approver / allocator grant (the route checks this server-side).
 * - Order decides the kind when one mission qualifies twice (approver's own request).
 */
export function fleetWorkItems(input: {
  mine: readonly FleetWorkMission[];
  pendingForApprover: readonly FleetWorkMission[];
  approvedForAllocator: readonly FleetWorkMission[];
}): NexusWorkItem[] {
  const groups = buildMissionTileGroups({
    pendingForApprover: input.pendingForApprover,
    mine: input.mine,
    approvedOrg: input.approvedForAllocator,
    canApprove: input.pendingForApprover.length > 0,
  });
  const out = new Map<string, NexusWorkItem>();
  const add = (row: NexusWorkItem) => { if (!out.has(row.id)) out.set(row.id, row); };
  for (const m of groups.pending_approval) add(item(m, "mission_approval", "open", "You (mission approver)"));
  for (const m of groups.awaiting_vehicle) add(item(m, "vehicle_allocation", "open", "You (fleet lead)"));
  for (const m of groups.my_requests) {
    add(isAwaitingDecision(m)
      ? item(m, "my_mission_request", "waiting", "Mission approver")
      : item(m, "create_trip", "open", "You (requestor)"));
  }
  return [...out.values()];
}

export function nexusCounts(items: readonly NexusWorkItem[], now = Date.now()) {
  const active = items.filter((i) => i.stateClass !== "completed");
  return {
    awaitingMe: active.filter((i) => i.stateClass === "open").length,
    overdue: active.filter((i) => i.dueAt && Date.parse(i.dueAt) < now).length,
    blocked: active.filter((i) => i.stateClass === "blocked").length,
  };
}
