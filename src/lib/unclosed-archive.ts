/**
 * Policy for trips and missions that were never closed out after their planned end.
 * Pure and client-safe (no database, no I/O): the job, the list endpoints, the
 * Needs close-out tile and the CLI dry-run all call these functions, so they agree.
 *
 * Calendar days are UTC days, the same convention as the other stale jobs
 * (src/lib/stale-approval.ts). A reminder is counted from the day it was delivered.
 *
 * Nothing is ever deleted: the last stage only archives (status `archived_unclosed`).
 */
import { addCalendarDays, calendarDaysBetween } from "@/lib/stale-approval";

export const UNCLOSED_ARCHIVED_STATUS = "archived_unclosed";

export type UnclosedKind = "trip" | "mission";
export type UnclosedStage = "none" | "remind1" | "remind2" | "archive";

export interface UnclosedConfig {
  remind1Days: number;
  remind2Days: number;
  archiveDays: number;
  /** Minimum calendar days between the 1st notice and the 2nd. */
  remindGapDays: number;
  /** Minimum calendar days between the 2nd notice and archiving. */
  archiveGapDays: number;
  maxPerRun: number;
}

export const DEFAULT_UNCLOSED_CONFIG: UnclosedConfig = {
  remind1Days: 3,
  remind2Days: 10,
  archiveDays: 21,
  remindGapDays: 7,
  archiveGapDays: 11,
  maxPerRun: 50,
};

function envInt(env: Record<string, string | undefined>, name: string, fallback: number, min: number): number {
  const raw = String(env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/** Thresholds from FM_UNCLOSED_* (invalid or missing values fall back to the defaults). */
export function loadUnclosedConfig(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): UnclosedConfig {
  const d = DEFAULT_UNCLOSED_CONFIG;
  return {
    remind1Days: envInt(env, "FM_UNCLOSED_REMIND1_DAYS", d.remind1Days, 1),
    remind2Days: envInt(env, "FM_UNCLOSED_REMIND2_DAYS", d.remind2Days, 1),
    archiveDays: envInt(env, "FM_UNCLOSED_ARCHIVE_DAYS", d.archiveDays, 1),
    remindGapDays: envInt(env, "FM_UNCLOSED_REMIND_GAP_DAYS", d.remindGapDays, 0),
    archiveGapDays: envInt(env, "FM_UNCLOSED_ARCHIVE_GAP_DAYS", d.archiveGapDays, 0),
    maxPerRun: envInt(env, "FM_UNCLOSED_MAX_PER_RUN", d.maxPerRun, 1),
  };
}

/** True when FM_UNCLOSED_ARCHIVE_ENABLED is 1/true/yes/on. Default OFF: the job only reminds. */
export function unclosedArchiveEnabled(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): boolean {
  return ["1", "true", "yes", "on"].includes(String(env.FM_UNCLOSED_ARCHIVE_ENABLED ?? "").trim().toLowerCase());
}

/** True unless FM_UNCLOSED_WA_ENABLED is explicitly 0/false/no/off. Default ON: both email and WhatsApp remind. */
export function unclosedWhatsappEnabled(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): boolean {
  const raw = String(env.FM_UNCLOSED_WA_ENABLED ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !["0", "false", "no", "off"].includes(raw);
}

export interface UnclosedState {
  /** First time the job or a reactivation put this item on the clock (audit only). */
  firstNoticeAt: Date | null;
  /** Set by Reactivate: the 3/10/21-day clock restarts from this day instead of the planned end. */
  restartAt: Date | null;
  /** When the 1st reminder was actually delivered. */
  notice1At: Date | null;
  /** When the 2nd reminder was actually delivered. */
  notice2At: Date | null;
}

export const EMPTY_UNCLOSED_STATE: UnclosedState = {
  firstNoticeAt: null,
  restartAt: null,
  notice1At: null,
  notice2At: null,
};

/**
 * `YYYY-MM-DD` prefix of a date or timestamp as a UTC day; null when there is none.
 * Timestamps are cut at the date (an end-of-day ISO stays on its own day).
 */
export function dayOf(raw: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Planned end of a trip: expected return, else the mission's return, then departure dates, else checkout day. */
export function plannedEndOfTrip(row: {
  expected_return_at?: string | null;
  mission_return_date?: string | null;
  mission_departure_date?: string | null;
  planned_departure_date?: string | null;
  checkout_at?: string | null;
}): Date | null {
  return (
    dayOf(row.expected_return_at) ||
    dayOf(row.mission_return_date) ||
    dayOf(row.mission_departure_date) ||
    dayOf(row.planned_departure_date) ||
    dayOf(row.checkout_at)
  );
}

/** Planned end of a mission with no trip: return date, else departure date. */
export function plannedEndOfMission(row: { return_date?: string | null; departure_date?: string | null }): Date | null {
  return dayOf(row.return_date) || dayOf(row.departure_date);
}

/** Whole calendar days after the planned end (0 on the end day, negative before it). */
export function daysOverdue(plannedEnd: Date, now: Date): number {
  return calendarDaysBetween(plannedEnd, now);
}

/** The day the stage thresholds count from: the planned end, or a later reactivation. */
function clockStart(plannedEnd: Date, state: UnclosedState): Date {
  const restart = state.restartAt ? dayOf(state.restartAt.toISOString()) : null;
  return restart && restart.getTime() > plannedEnd.getTime() ? restart : plannedEnd;
}

/**
 * The one stage due for this item on this run (at most one per item per run).
 *  - remind1: end + remind1Days
 *  - remind2: 1st reminder delivered AND end + remind2Days AND remindGapDays since the 1st
 *  - archive: 2nd reminder delivered AND end + archiveDays AND archiveGapDays since the 2nd
 * Items already far overdue still get remind1 first, so none is archived without both reminders
 * delivered and the full gaps.
 */
export function decideUnclosed(
  item: { plannedEnd: Date; departed?: boolean },
  state: UnclosedState,
  now: Date,
  cfg: UnclosedConfig = DEFAULT_UNCLOSED_CONFIG,
): UnclosedStage {
  const elapsed = calendarDaysBetween(clockStart(item.plannedEnd, state), now);
  if (!state.notice1At) return elapsed >= cfg.remind1Days ? "remind1" : "none";
  if (!state.notice2At) {
    return elapsed >= cfg.remind2Days && calendarDaysBetween(state.notice1At, now) >= cfg.remindGapDays
      ? "remind2"
      : "none";
  }
  // Trips that departed and never checked back in are never auto-archived; leave them to fleet management.
  if (item.departed) return "none";
  return elapsed >= cfg.archiveDays && calendarDaysBetween(state.notice2At, now) >= cfg.archiveGapDays
    ? "archive"
    : "none";
}

/** Reminder state shown to users. */
export type UnclosedLabelKey = "none" | "first_sent" | "second_sent" | "archives_in";

export interface UnclosedView {
  daysOverdue: number;
  /** Stage the job would apply on a run today. */
  due: UnclosedStage;
  labelKey: UnclosedLabelKey;
  /** For `archives_in`: calendar days until the earliest archive run (0 = the next run). */
  daysUntilArchive: number | null;
}

/** Earliest day an item whose 2nd reminder was delivered can be archived. */
export function earliestArchiveDay(item: { plannedEnd: Date; departed?: boolean }, state: UnclosedState, cfg: UnclosedConfig): Date | null {
  if (item.departed) return null;
  if (!state.notice2At) return null;
  const byEnd = addCalendarDays(clockStart(item.plannedEnd, state), cfg.archiveDays);
  const byGap = addCalendarDays(state.notice2At, cfg.archiveGapDays);
  return byEnd.getTime() >= byGap.getTime() ? byEnd : byGap;
}

/** Days overdue and the reminder-stage label; the tile, the list endpoints and the job read this. */
export function describeUnclosed(
  item: { plannedEnd: Date; departed?: boolean },
  state: UnclosedState,
  now: Date,
  cfg: UnclosedConfig = DEFAULT_UNCLOSED_CONFIG,
): UnclosedView {
  const due = decideUnclosed(item, state, now, cfg);
  const overdue = daysOverdue(item.plannedEnd, now);
  if (state.notice2At) {
    if (item.departed) {
      return { daysOverdue: overdue, due, labelKey: "second_sent", daysUntilArchive: null };
    }
    const day = earliestArchiveDay(item, state, cfg);
    const left = day ? Math.max(0, calendarDaysBetween(now, day)) : 0;
    return { daysOverdue: overdue, due, labelKey: "archives_in", daysUntilArchive: left };
  }
  if (state.notice1At) return { daysOverdue: overdue, due, labelKey: "first_sent", daysUntilArchive: null };
  return { daysOverdue: overdue, due, labelKey: "none", daysUntilArchive: null };
}

/** An item belongs on the Needs close-out tile once its planned end day has passed. */
export function isPastPlannedEnd(plannedEnd: Date, now: Date): boolean {
  return calendarDaysBetween(plannedEnd, now) >= 1;
}

/** What the user can do about an item. `cancel_trip` is "did not travel" (never departed only). */
export type UnclosedAction = "check_in" | "start_trip" | "cancel_trip" | "close_mission";

export function unclosedActions(item: { kind: UnclosedKind; departed: boolean }): UnclosedAction[] {
  if (item.kind === "mission") return ["close_mission"];
  return item.departed ? ["check_in"] : ["start_trip", "cancel_trip"];
}

/** Flat annotation attached to mission rows by GET /api/missions (and read by the Needs close-out tile). */
export interface UnclosedAnnotation {
  unclosed_kind: UnclosedKind;
  unclosed_id: string;
  /** Human-readable reference of the open trip (or of the mission when it has no trip). */
  unclosed_ref: string | null;
  unclosed_planned_end: string;
  unclosed_days_overdue: number;
  unclosed_label_key: UnclosedLabelKey;
  unclosed_days_until_archive: number | null;
  unclosed_due: UnclosedStage;
  unclosed_departed: boolean;
  /** The signed-in user may cancel this trip as "did not travel" (never departed only). */
  unclosed_can_cancel: boolean;
}

/** Tile text for a reminder stage; `labels` is the `unclosed.stage` tree of src/i18n/messages.ts. */
export function unclosedLabelText(
  labels: { none: string; first_sent: string; second_sent?: string; archives_in: string; archives_next_run: string },
  view: Pick<UnclosedView, "labelKey" | "daysUntilArchive">,
): string {
  if (view.labelKey === "none") return labels.none;
  if (view.labelKey === "first_sent") return labels.first_sent;
  if (view.labelKey === "second_sent") return labels.second_sent ?? labels.first_sent;
  const n = view.daysUntilArchive ?? 0;
  return n <= 0 ? labels.archives_next_run : labels.archives_in.replace("{n}", String(n));
}
