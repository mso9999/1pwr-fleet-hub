/**
 * State changes for the unclosed trip/mission auto-archive: record a delivered reminder,
 * archive, restore (Reactivate). Every change writes an audit entry. Nothing is deleted:
 * archiving only changes the status to `archived_unclosed` and remembers the previous one.
 */
import type Database from "better-sqlite3";
import { recordMutation, type MutationActor } from "@/lib/record-mutation-log";
import { closeUnallocatedRequests } from "@/lib/stale-allocation-job";
import { UNCLOSED_ARCHIVED_STATUS, type UnclosedKind, type UnclosedStage } from "@/lib/unclosed-archive";

export const SYSTEM_ACTOR: MutationActor = { id: "system", name: "Fleet Hub", role: "", department: "" };
export const UNCLOSED_ARCHIVE_REASON = "Automatically archived: never closed out after the planned end and two reminders.";

const TABLE: Record<UnclosedKind, "trips" | "missions"> = { trip: "trips", mission: "missions" };
const ENTITY: Record<UnclosedKind, "trip" | "mission"> = { trip: "trip", mission: "mission" };

export interface ReminderAudit {
  stage: Exclude<UnclosedStage, "none">;
  plannedEnd: string;
  daysOverdue: number;
  /** Count only: addresses never go into the audit trail. */
  recipients: number;
  delivered: boolean;
  error?: string;
  departed?: boolean;
}

function orgOf(db: Database.Database, kind: UnclosedKind, id: string): string {
  const row = db.prepare(`SELECT organization_id FROM ${TABLE[kind]} WHERE id = ?`).get(id) as { organization_id?: string } | undefined;
  return String(row?.organization_id || "");
}

/** Stamp the start of the clock (audit only) the first time the job sees an overdue item. */
export function stampFirstNotice(db: Database.Database, kind: UnclosedKind, id: string, nowIso: string): void {
  db.prepare(`UPDATE ${TABLE[kind]} SET unclosed_first_notice_at = ? WHERE id = ? AND unclosed_first_notice_at IS NULL`).run(nowIso, id);
}

/** Audit one reminder attempt. State advances only when it was delivered. */
export function recordReminder(
  db: Database.Database,
  kind: UnclosedKind,
  id: string,
  nowIso: string,
  audit: ReminderAudit,
): void {
  if (audit.delivered) {
    const col = audit.stage === "remind1" ? "unclosed_notice1_at" : "unclosed_notice2_at";
    db.prepare(
      `UPDATE ${TABLE[kind]} SET ${col} = ?, unclosed_first_notice_at = COALESCE(unclosed_first_notice_at, ?) WHERE id = ?`,
    ).run(nowIso, nowIso, id);
  }
  recordMutation(db, {
    entityType: ENTITY[kind],
    entityId: id,
    organizationId: orgOf(db, kind, id),
    action: "unclosed_reminder",
    actor: SYSTEM_ACTOR,
    reason: audit.delivered ? `unclosed_${audit.stage}_delivered` : `unclosed_${audit.stage}_not_delivered`,
    after: { ...audit, at: nowIso },
  });
}

export const UNCLOSED_REQUEST_CANCEL_ACTION = "unclosed_archive_request_cancel";

function unassignedOpenRequests(
  db: Database.Database,
  missionId: string,
): Array<{ id: string; organizationId: string; status: string }> {
  const rows = db
    .prepare(
      "SELECT id, organization_id, status FROM vehicle_requests " +
      "WHERE mission_id = ? AND lower(status) IN ('requested', 'approved') " +
      "AND trim(COALESCE(assigned_vehicle_id, '')) = ''",
    )
    .all(missionId) as Array<{ id: string; organization_id: string | null; status: string | null }>;
  return rows.map((r) => ({
    id: String(r.id),
    organizationId: String(r.organization_id || ""),
    status: String(r.status || "requested").toLowerCase(),
  }));
}

/** Reopen the unassigned requests that archiving this mission cancelled, if nothing changed them since. */
function reopenRequestsCancelledByArchive(db: Database.Database, missionId: string, nowIso: string, actor: MutationActor): string[] {
  const rows = db
    .prepare(
      "SELECT id, organization_id FROM vehicle_requests " +
      "WHERE mission_id = ? AND lower(status) = 'cancelled' AND rejection_reason = ? " +
      "AND trim(COALESCE(assigned_vehicle_id, '')) = ''",
    )
    .all(missionId, UNCLOSED_ARCHIVE_REASON) as Array<{ id: string; organization_id: string | null }>;
  const reopened: string[] = [];
  for (const row of rows) {
    const last = db
      .prepare(
        "SELECT action, before_json FROM record_mutation_log " +
        "WHERE entity_type = 'vehicle_request' AND entity_id = ? " +
        "AND action IN (?, 'allocation_cancel') " +
        "ORDER BY rowid DESC LIMIT 1",
      )
      .get(row.id, UNCLOSED_REQUEST_CANCEL_ACTION) as { action: string; before_json: string } | undefined;
    if (!last || last.action !== UNCLOSED_REQUEST_CANCEL_ACTION) continue;
    let prev = "requested";
    try {
      const b = JSON.parse(last.before_json || "{}") as { status?: string };
      if (b.status && ["requested", "approved"].includes(b.status.toLowerCase())) prev = b.status.toLowerCase();
    } catch {
      /* fall back to requested */
    }
    const res = db
      .prepare(
        "UPDATE vehicle_requests SET status = ?, rejection_reason = '', updated_at = ? " +
        "WHERE id = ? AND lower(status) = 'cancelled'",
      )
      .run(prev, nowIso, row.id);
    if (res.changes !== 1) continue;
    reopened.push(row.id);
    recordMutation(db, {
      entityType: "vehicle_request",
      entityId: row.id,
      organizationId: String(row.organization_id || ""),
      action: "unclosed_restore_request_reopen",
      actor,
      reason: "Reopened: mission " + missionId + " reactivated.",
      before: { status: "cancelled" },
      after: { status: prev, missionId },
    });
  }
  return reopened;
}

export interface ArchiveResult {
  archived: boolean;
  /** Missions archived together with a trip. */
  cascadedMissionId?: string;
}

/**
 * Archive an item. A trip's mission is archived with it. The vehicle is never touched: a trip that
 * departed and was never checked in may still be out, and the audit entry says so.
 */
export function archiveUnclosed(
  db: Database.Database,
  kind: UnclosedKind,
  id: string,
  nowIso: string,
  detail: { plannedEnd: string; daysOverdue: number; recipients: number; delivered: boolean; departed: boolean },
): ArchiveResult {
  const tx = db.transaction((): ArchiveResult => {
    const upd =
      kind === "trip"
        ? db
            .prepare(
              `UPDATE trips
               SET lifecycle_status = ?, unclosed_prev_status = COALESCE(NULLIF(lifecycle_status, ''), 'active'), unclosed_archived_at = ?
               WHERE id = ? AND COALESCE(lifecycle_status, 'active') = 'active'
                 AND (checkin_at IS NULL OR trim(checkin_at) = '')
                 AND (departed_at IS NULL OR trim(departed_at) = '')`,
            )
            .run(UNCLOSED_ARCHIVED_STATUS, nowIso, id)
        : db
            .prepare(
              `UPDATE missions
               SET lifecycle_status = ?, unclosed_prev_status = COALESCE(NULLIF(lifecycle_status, ''), 'active'),
                   unclosed_archived_at = ?, updated_at = ?
               WHERE id = ? AND lower(COALESCE(lifecycle_status, 'active')) = 'active' AND trim(COALESCE(trip_id, '')) = ''`,
            )
            .run(UNCLOSED_ARCHIVED_STATUS, nowIso, nowIso, id);
    if (upd.changes === 0) return { archived: false };

    let cascaded: string | undefined;
    if (kind === "trip") {
      const trip = db.prepare("SELECT mission_id FROM trips WHERE id = ?").get(id) as { mission_id?: string | null } | undefined;
      const missionId = String(trip?.mission_id || "").trim();
      if (missionId) {
        const m = db
          .prepare(
            `UPDATE missions
             SET lifecycle_status = ?, unclosed_prev_status = COALESCE(NULLIF(lifecycle_status, ''), 'active'),
                 unclosed_archived_at = ?, updated_at = ?
             WHERE id = ? AND lower(COALESCE(lifecycle_status, 'active')) = 'active'`,
          )
          .run(UNCLOSED_ARCHIVED_STATUS, nowIso, nowIso, missionId);
        if (m.changes > 0) cascaded = missionId;
      }
    } else {
      // Remember which unassigned requests this archive cancels (and their status before) so
      // Reactivate can reopen exactly those, not requests cancelled by hand earlier.
      const open = unassignedOpenRequests(db, id);
      closeUnallocatedRequests(db, id, UNCLOSED_ARCHIVE_REASON, nowIso);
      for (const req of open) {
        const after = db.prepare("SELECT status FROM vehicle_requests WHERE id = ?").get(req.id) as { status?: string } | undefined;
        if (String(after?.status || "").toLowerCase() !== "cancelled") continue;
        recordMutation(db, {
          entityType: "vehicle_request",
          entityId: req.id,
          organizationId: req.organizationId,
          action: UNCLOSED_REQUEST_CANCEL_ACTION,
          actor: SYSTEM_ACTOR,
          reason: UNCLOSED_ARCHIVE_REASON,
          before: { status: req.status },
          after: { status: "cancelled", missionId: id, archivedAt: nowIso },
        });
      }
    }

    const org = orgOf(db, kind, id);
    recordMutation(db, {
      entityType: ENTITY[kind],
      entityId: id,
      organizationId: org,
      action: "unclosed_archive",
      actor: SYSTEM_ACTOR,
      reason: UNCLOSED_ARCHIVE_REASON,
      before: { status: "active" },
      after: {
        status: UNCLOSED_ARCHIVED_STATUS,
        stage: "archive",
        archivedAt: nowIso,
        plannedEnd: detail.plannedEnd,
        daysOverdue: detail.daysOverdue,
        recipients: detail.recipients,
        archiveNoticeDelivered: detail.delivered,
        departedNeverCheckedIn: kind === "trip" && detail.departed,
        vehicleStatusChanged: false,
        ...(cascaded ? { cascadedMissionId: cascaded } : {}),
      },
    });
    if (cascaded) {
      recordMutation(db, {
        entityType: "mission",
        entityId: cascaded,
        organizationId: org,
        action: "unclosed_archive",
        actor: SYSTEM_ACTOR,
        reason: `Archived together with trip ${id}.`,
        before: { status: "active" },
        after: { status: UNCLOSED_ARCHIVED_STATUS, archivedAt: nowIso, viaTripId: id },
      });
    }
    return { archived: true, cascadedMissionId: cascaded };
  });
  return tx();
}

export interface RestoreResult {
  restored: boolean;
  /** Ids of the other record (trip or mission) restored with this one. */
  alsoRestored: string[];
  /** Unassigned vehicle requests reopened because archiving had cancelled them. */
  reopenedRequestIds?: string[];
}

function restoreOne(db: Database.Database, kind: UnclosedKind, id: string, nowIso: string, actor: MutationActor, reason: string): boolean {
  const table = TABLE[kind];
  const row = db.prepare(`SELECT lifecycle_status, unclosed_prev_status, organization_id FROM ${table} WHERE id = ?`).get(id) as
    | { lifecycle_status: string | null; unclosed_prev_status: string | null; organization_id: string }
    | undefined;
  if (!row || String(row.lifecycle_status || "").toLowerCase() !== UNCLOSED_ARCHIVED_STATUS) return false;
  const prev = String(row.unclosed_prev_status || "").trim();
  const restoreTo = !prev || prev === UNCLOSED_ARCHIVED_STATUS ? "active" : prev;
  db.prepare(
    `UPDATE ${table}
     SET lifecycle_status = ?, unclosed_prev_status = NULL, unclosed_archived_at = NULL,
         unclosed_notice1_at = NULL, unclosed_notice2_at = NULL,
         unclosed_first_notice_at = ?, unclosed_restart_at = ?
     WHERE id = ?`,
  ).run(restoreTo, nowIso, nowIso, id);
  if (kind === "mission") db.prepare("UPDATE missions SET updated_at = ? WHERE id = ?").run(nowIso, id);
  recordMutation(db, {
    entityType: ENTITY[kind],
    entityId: id,
    organizationId: String(row.organization_id || ""),
    action: "unclosed_restore",
    actor,
    reason,
    before: { status: UNCLOSED_ARCHIVED_STATUS },
    after: { status: restoreTo, remindersReset: true, clockRestartedAt: nowIso },
  });
  return true;
}

/**
 * Reactivate an archived trip or mission: restore the previous status, clear the reminder state and
 * restart the clock at `nowIso` so it is not archived again straight away. The linked mission (or
 * trips of the mission) archived with it are restored too.
 */
export function restoreUnclosed(
  db: Database.Database,
  kind: UnclosedKind,
  id: string,
  nowIso: string,
  actor: MutationActor,
  reason: string,
): RestoreResult {
  const tx = db.transaction((): RestoreResult => {
    if (!restoreOne(db, kind, id, nowIso, actor, reason)) return { restored: false, alsoRestored: [] };
    const also: string[] = [];
    if (kind === "mission") {
      const trips = db
        .prepare("SELECT id FROM trips WHERE mission_id = ? AND COALESCE(lifecycle_status, 'active') = ?")
        .all(id, UNCLOSED_ARCHIVED_STATUS) as Array<{ id: string }>;
      for (const t of trips) if (restoreOne(db, "trip", t.id, nowIso, actor, reason)) also.push(t.id);
    } else {
      const trip = db.prepare("SELECT mission_id FROM trips WHERE id = ?").get(id) as { mission_id?: string | null } | undefined;
      const missionId = String(trip?.mission_id || "").trim();
      if (missionId && restoreOne(db, "mission", missionId, nowIso, actor, reason)) also.push(missionId);
    }
    // Reopen unassigned vehicle requests that archiving cancelled (no-trip missions).
    const missionIds = kind === "mission" ? [id] : also;
    const reopened: string[] = [];
    for (const mid of missionIds) reopened.push(...reopenRequestsCancelledByArchive(db, mid, nowIso, actor));
    return { restored: true, alsoRestored: also, reopenedRequestIds: reopened };
  });
  return tx();
}
