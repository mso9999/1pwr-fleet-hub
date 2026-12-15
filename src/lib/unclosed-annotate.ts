/**
 * Adds the unclosed-item fields to mission rows (GET /api/missions), using the same candidate query
 * and the same pure stage function as the daily job, so the Needs close-out tile always agrees with it.
 */
import type Database from "better-sqlite3";
import {
  describeUnclosed,
  isPastPlannedEnd,
  loadUnclosedConfig,
  type UnclosedAnnotation,
  type UnclosedConfig,
} from "@/lib/unclosed-archive";
import { loadUnclosedCandidates } from "@/lib/unclosed-candidates";
import { canCancelTrip, type CancelUser } from "@/lib/trip-cancel";

const ymd = (d: Date): string => d.toISOString().slice(0, 10);

export function annotateUnclosed<T extends { id?: unknown }>(
  db: Database.Database,
  organizationId: string,
  rows: readonly T[],
  user: CancelUser | null,
  opts: { now?: Date; cfg?: UnclosedConfig } = {},
): Array<T & Partial<UnclosedAnnotation>> {
  const now = opts.now ?? new Date();
  const cfg = opts.cfg ?? loadUnclosedConfig();
  const byMission = new Map<string, ReturnType<typeof loadUnclosedCandidates>[number]>();
  for (const c of loadUnclosedCandidates(db, { organizationId })) {
    if (c.missionId && isPastPlannedEnd(c.plannedEnd, now)) byMission.set(c.missionId, c);
  }
  return rows.map((row) => {
    const c = byMission.get(String(row.id || ""));
    if (!c) return row;
    const view = describeUnclosed(c, c.state, now, cfg);
    let canCancel = false;
    if (user && c.kind === "trip" && !c.departed) {
      const trip = db.prepare("SELECT * FROM trips WHERE id = ?").get(c.id) as Record<string, unknown> | undefined;
      canCancel = !!trip && canCancelTrip(db, trip, user);
    }
    return {
      ...row,
      unclosed_kind: c.kind,
      unclosed_id: c.id,
      unclosed_ref: c.ref,
      unclosed_planned_end: ymd(c.plannedEnd),
      unclosed_days_overdue: view.daysOverdue,
      unclosed_label_key: view.labelKey,
      unclosed_days_until_archive: view.daysUntilArchive,
      unclosed_due: view.due,
      unclosed_departed: c.departed,
      unclosed_can_cancel: canCancel,
    };
  });
}
