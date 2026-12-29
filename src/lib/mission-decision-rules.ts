/**
 * The rules for a mission's two statuses: approval_status (has it been agreed) and
 * lifecycle_status (is it still going ahead). One place for the actions in Fleet and
 * for decisions arriving from HR.
 */
export type MissionState = {
  approval_status?: unknown;
  lifecycle_status?: unknown;
  approved_at?: unknown;
  approved_by_id?: unknown;
  hr_source_updated_at?: unknown;
};

const lc = (value: unknown): string => String(value ?? "").trim().toLowerCase();

/** Finished missions. Deferred and checkout-hold missions are still live. */
const CLOSED_LIFECYCLES: Record<string, string> = {
  withdrawn: "was withdrawn",
  cancelled: "was cancelled",
  capacity_cancelled: "was cancelled for lack of vehicles",
  expired_no_trip: "expired because no trip was created",
  archived_unclosed: "was archived because it was never closed out",
};

/** Why this mission cannot be approved, rejected or sent back; null when it can. */
export function missionDecisionBlock(mission: MissionState): string | null {
  const approval = lc(mission.approval_status);
  const closed = CLOSED_LIFECYCLES[lc(mission.lifecycle_status)];
  if (closed) return `This mission ${closed} and can no longer be decided.`;
  if (approval === "cancelled") return "This mission was cancelled and can no longer be decided.";
  if (approval === "draft") return "This mission is still a draft. The requestor must submit it first.";
  return null;
}

export type MissionStep = "hold" | "defer" | "cancel_capacity" | "reactivate" | "resubmit" | "withdraw" | "edit";

/** Which lifecycles each step may start from. */
const STEP_FROM: Record<MissionStep, { from: string[]; verb: string }> = {
  hold: { from: ["active", "deferred"], verb: "put on checkout hold" },
  defer: { from: ["active", "checkout_hold"], verb: "deferred" },
  cancel_capacity: { from: ["active", "checkout_hold", "deferred"], verb: "cancelled for capacity" },
  // Archived missions have their own restore path, which also restores the trip.
  reactivate: { from: ["deferred", "checkout_hold", "capacity_cancelled", "expired_no_trip"], verb: "reactivated" },
  resubmit: { from: ["active", "deferred", "checkout_hold"], verb: "resubmitted" },
  withdraw: { from: ["active", "deferred", "checkout_hold"], verb: "withdrawn" },
  edit: { from: ["active", "deferred", "checkout_hold"], verb: "changed" },
};

/** Why this step is not possible in the mission's current state; null when it is. */
export function missionStepBlock(mission: MissionState, step: MissionStep): string | null {
  const approval = lc(mission.approval_status);
  const lifecycle = lc(mission.lifecycle_status) || "active";
  const { from, verb } = STEP_FROM[step];
  if (approval === "cancelled") return `This mission was cancelled and cannot be ${verb}. File a new one.`;
  if (["hold", "defer", "cancel_capacity"].includes(step) && ["draft", "rejected"].includes(approval)) {
    return `This mission ${approval === "draft" ? "is still a draft" : "was rejected"} and cannot be ${verb}.`;
  }
  if (from.includes(lifecycle)) return null;
  const closed = CLOSED_LIFECYCLES[lifecycle];
  return `This mission ${closed || `is ${lifecycle === "checkout_hold" ? "on checkout hold" : lifecycle.replace(/_/g, " ")}`} and cannot be ${verb}.`;
}

/** True while the mission's trip has not been checked in. */
export function hasOpenTrip(db: { prepare(sql: string): { get(...args: unknown[]): unknown } }, tripId: unknown): boolean {
  const id = String(tripId || "").trim();
  if (!id) return false;
  const trip = db.prepare("SELECT checkin_at FROM trips WHERE id = ?").get(id) as { checkin_at: string | null } | undefined;
  return Boolean(trip && !trip.checkin_at);
}

export function isMissionDecided(mission: MissionState): boolean {
  return ["approved", "rejected"].includes(lc(mission.approval_status));
}

/**
 * When the standing decision was made, in ms. A decision made in Fleet is timed by
 * approved_at; one that came from HR keeps the time HR gave it. Null when unknown.
 */
export function missionDecisionTime(mission: MissionState): number | null {
  const fromHr = lc(mission.approved_by_id) === "integration";
  const text = String((fromHr ? mission.hr_source_updated_at || mission.approved_at : mission.approved_at) || "").trim();
  const at = text ? Date.parse(text) : NaN;
  return Number.isNaN(at) ? null : at;
}

/**
 * First decision wins: an HR update replaces a standing decision only if HR made its
 * own decision earlier. With no known time, the standing decision is kept.
 */
export function hrUpdateConflicts(mission: MissionState, nextApproval: string, incomingAt: number): boolean {
  if (!isMissionDecided(mission) || lc(nextApproval) === lc(mission.approval_status)) return false;
  if (!["approved", "rejected"].includes(lc(nextApproval))) return true;
  const decidedAt = missionDecisionTime(mission);
  return decidedAt === null || incomingAt >= decidedAt;
}
