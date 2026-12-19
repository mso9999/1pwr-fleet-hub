import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { missionDateRangesOverlap, normalizeMissionDestination } from "@/lib/mission-duplicates";
import { recordMutation, type MutationActor } from "@/lib/record-mutation-log";

type Plan = {
  organizationId: string;
  createdById: string;
  title: string;
  destination: string;
  departureLocation: string;
  departureDate: string;
  returnDate: string;
  excludeMissionId?: string;
};
export type MissionReviewChoice = {
  token: string;
  action: "replace" | "separate";
  missionId?: string;
  reason?: string;
};
export type MissionReviewMatch = {
  id: string;
  title: string;
  destination: string;
  departure_location: string;
  departure_date: string;
  return_date: string;
  approval_status: string;
  created_at: string;
  editable: boolean;
  replaceable: boolean;
  blockedReason: string;
  differences: string[];
};
export type MissionReviewRequired = {
  code: "similar_mission_exists";
  error: string;
  missions: MissionReviewMatch[];
  reviewToken: string;
};
type SourceRow = Omit<MissionReviewMatch, "editable" | "replaceable" | "blockedReason" | "differences"> &
  { updated_at: string; trip_id: string; assigned_vehicle_id: string; linked: number };

function normalizedPlace(value: string): string {
  return normalizeMissionDestination(value).normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]/gu, "");
}
const startDay = (value: string) => String(value || "").slice(0, 10);
const dayDistance = (a: string, b: string) =>
  Math.abs(Date.parse(startDay(a)) - Date.parse(startDay(b))) / 86400000;

function findMatches(db: Database.Database, plan: Plan): SourceRow[] {
  const destination = normalizedPlace(plan.destination);
  if (!plan.createdById || !destination || !startDay(plan.departureDate)) return [];
  const rows = db.prepare(`
    SELECT m.id, m.title, m.destination, m.departure_location, m.departure_date, m.return_date,
           lower(m.approval_status) AS approval_status, m.created_at, m.updated_at, m.trip_id, m.assigned_vehicle_id,
           (EXISTS (SELECT 1 FROM trips t WHERE t.mission_id = m.id)
            OR EXISTS (SELECT 1 FROM vehicle_requests vr WHERE vr.mission_id = m.id AND lower(vr.status) IN ('requested','approved','assigned'))
            OR EXISTS (SELECT 1 FROM vehicle_reservations res WHERE res.mission_id = m.id AND lower(res.status) = 'active')
            OR EXISTS (SELECT 1 FROM mission_pr_links pr WHERE pr.mission_id = m.id)
            OR trim(COALESCE(m.hr_request_id,'')) <> ''
            OR trim(COALESCE(m.linked_manifest_ids,'')) NOT IN ('','[]')) AS linked
    FROM missions m
    WHERE m.organization_id = ? AND m.created_by_id = ?
      AND m.id <> ?
      AND lower(COALESCE(m.status, 'planned')) = 'planned'
      AND lower(COALESCE(m.lifecycle_status, 'active')) = 'active'
      AND lower(m.approval_status) IN ('pending', 'revision_requested', 'approved')
      AND substr(m.departure_date,1,10) <= date(?, '+1 day')
      AND substr(COALESCE(NULLIF(m.return_date,''),m.departure_date),1,10) >= date(?, '-1 day')
    ORDER BY m.created_at DESC, m.id
  `).all(plan.organizationId, plan.createdById, plan.excludeMissionId || "",
    startDay(plan.returnDate || plan.departureDate), startDay(plan.departureDate)) as SourceRow[];
  return rows.filter((row) => {
    if (normalizedPlace(row.destination) !== destination) return false;
    if (missionDateRangesOverlap(plan.departureDate, plan.returnDate, row.departure_date, row.return_date)) return true;
    // A one-day slip is a plausible resubmission only when title and origin also agree.
    const title = normalizedPlace(plan.title);
    return !!title && title === normalizedPlace(row.title) &&
      normalizedPlace(plan.departureLocation || "HQ") === normalizedPlace(row.departure_location || "HQ") &&
      dayDistance(plan.departureDate, row.departure_date) <= 1;
  });
}

function publicMatch(row: SourceRow, plan: Plan): MissionReviewMatch {
  const differences: string[] = [];
  if (normalizedPlace(row.title) !== normalizedPlace(plan.title)) differences.push("title");
  if (normalizedPlace(row.departure_location || "HQ") !== normalizedPlace(plan.departureLocation || "HQ")) differences.push("origin");
  if (startDay(row.departure_date) !== startDay(plan.departureDate) ||
      startDay(row.return_date || row.departure_date) !== startDay(plan.returnDate || plan.departureDate)) differences.push("dates");
  const editable = row.approval_status !== "approved" && !String(row.trip_id || "").trim();
  const replaceable = editable && !row.linked && !String(row.assigned_vehicle_id || "").trim();
  const blockedReason = row.approval_status === "approved"
    ? "Already approved. For a change to this mission, ask Fleet or management to revise or cancel it."
    : !replaceable
      ? "Trip, vehicle, procurement, HR or load-out activity is already linked. Ask Fleet to review it before replacing this mission."
      : "";
  const { id, title, destination, departure_location, departure_date, return_date, approval_status, created_at } = row;
  return { id, title, destination, departure_location, departure_date, return_date,
    approval_status, created_at, editable, replaceable, blockedReason, differences };
}

export function readMissionReviewChoice(value: unknown): MissionReviewChoice | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.token !== "string" || (row.action !== "replace" && row.action !== "separate")) return null;
  return {
    token: row.token, action: row.action,
    ...(typeof row.missionId === "string" ? { missionId: row.missionId } : {}),
    ...(typeof row.reason === "string" ? { reason: row.reason.trim().slice(0, 500) } : {}),
  };
}

/** Compare candidates and execute the accepted write under one SQLite lock. */
export function submitWithMissionDuplicateReview(
  db: Database.Database,
  plan: Plan,
  rawChoice: unknown,
  actor: MutationActor,
  write: () => string,
): { ok: true; id: string; replacedId?: string; separateReason?: string } | { ok: false; review: MissionReviewRequired } {
  return db.transaction(() => {
    const rows = findMatches(db, plan);
    const missions = rows.map((row) => publicMatch(row, plan));
    const reviewToken = createHash("sha256").update(JSON.stringify({ plan, rows })).digest("hex");
    const choice = readMissionReviewChoice(rawChoice);
    const tokenMatches = choice?.token === reviewToken;
    const reject = (error: string) => ({ ok: false as const, review: { code: "similar_mission_exists" as const, error, missions, reviewToken } });
    if (!missions.length) {
      // An explicit replacement must never silently become an ordinary submission.
      if (choice?.action === "replace") return reject("The earlier mission changed. Check your requests again before submitting.");
      return { ok: true as const, id: write() };
    }
    if (!tokenMatches || !choice) return reject("This may duplicate an earlier mission. Review the matching requests before continuing.");
    if (choice.action === "separate") {
      if ((choice.reason || "").length < 8) return reject("Explain why this is a separate mission (at least 8 characters).");
      return { ok: true as const, id: write(), separateReason: choice.reason };
    }
    const target = missions.find((row) => row.id === choice.missionId && row.replaceable);
    if (!target || missions.length !== 1) return reject("The earlier mission cannot safely be replaced. Review your requests or explain why this is separate.");
    const id = write();
    // Writing second is deliberate: a failed submission cannot retire the original.
    const note = "Withdrawn by requester and replaced by mission " + id;
    const result = db.prepare(`UPDATE missions SET approval_status = 'cancelled', lifecycle_status = 'withdrawn',
      rejection_reason = ?, updated_at = ? WHERE id = ? AND organization_id = ? AND created_by_id = ?`)
      .run(note, new Date().toISOString(), target.id, plan.organizationId, plan.createdById);
    if (result.changes !== 1) throw new Error("Earlier mission changed during replacement");
    recordMutation(db, { entityType: "mission", entityId: target.id, organizationId: plan.organizationId,
      action: "update", actor, reason: "requestor_withdraw_replaced",
      before: { approval_status: target.approval_status },
      after: { approval_status: "cancelled", lifecycle_status: "withdrawn", replacedByMissionId: id } });
    return { ok: true as const, id, replacedId: target.id };
  }).immediate();
}
