/**
 * Which trips and missions are "not closed out", read from the database.
 * One read-only SELECT feeds the job, the list endpoints (Needs close-out tile) and the CLI
 * (`--print-query` exports the same SELECT so ops can dry-run against a prod DB copy).
 * Pure row -> candidate mapping lives here too, so `--rows-json` needs no database.
 *
 * Closed out:
 *  - trip: checkin_at set, or lifecycle cancelled / archived_unclosed
 *  - mission: not approved+active, or status completed/cancelled/rejected/expired
 * A mission that has a trip is covered through that trip (a mission whose trip was checked in,
 * or that still has an active trip, is never a mission candidate).
 */
import type Database from "better-sqlite3";
import {
  EMPTY_UNCLOSED_STATE,
  plannedEndOfMission,
  plannedEndOfTrip,
  type UnclosedKind,
  type UnclosedState,
} from "@/lib/unclosed-archive";
import { parseDbTime } from "@/lib/stale-approval";
import { refCountry } from "@/lib/human-ref";

/** Flat row exported by `unclosedCandidatesSql` (no names, emails or phone numbers). */
export interface UnclosedRow {
  kind: UnclosedKind;
  id: string;
  ref: string | null;
  organization_id: string;
  mission_id: string | null;
  destination: string | null;
  departed: number;
  expected_return_at: string | null;
  mission_return_date: string | null;
  mission_departure_date: string | null;
  planned_departure_date: string | null;
  checkout_at: string | null;
  return_date: string | null;
  departure_date: string | null;
  first_notice_at: string | null;
  restart_at: string | null;
  notice1_at: string | null;
  notice2_at: string | null;
}

export interface UnclosedCandidate {
  kind: UnclosedKind;
  id: string;
  ref: string | null;
  organizationId: string;
  country: string;
  /** Mission this item belongs to (the mission itself for kind=mission). */
  missionId: string | null;
  destination: string;
  departed: boolean;
  plannedEnd: Date;
  state: UnclosedState;
}

const CLOSED_MISSION_STATUSES = "'completed', 'cancelled', 'rejected', 'expired'";

/**
 * The candidate SELECT. `withState: false` is for a database that has not been migrated yet
 * (no unclosed_* columns, no trips.lifecycle_status): every item then has an empty reminder state.
 * `withRef: false` is for a database older than the human-readable references (no `ref` column).
 */
export function unclosedCandidatesSql(opts: { withState?: boolean; withRef?: boolean; organizationId?: boolean } = {}): string {
  const withState = opts.withState !== false;
  const tripRef = opts.withRef === false ? "NULL" : "t.ref";
  const missionRef = opts.withRef === false ? "NULL" : "m.ref";
  const tripState = withState
    ? "t.unclosed_first_notice_at AS first_notice_at, t.unclosed_restart_at AS restart_at, t.unclosed_notice1_at AS notice1_at, t.unclosed_notice2_at AS notice2_at"
    : "NULL AS first_notice_at, NULL AS restart_at, NULL AS notice1_at, NULL AS notice2_at";
  const missionState = withState
    ? "m.unclosed_first_notice_at AS first_notice_at, m.unclosed_restart_at AS restart_at, m.unclosed_notice1_at AS notice1_at, m.unclosed_notice2_at AS notice2_at"
    : "NULL AS first_notice_at, NULL AS restart_at, NULL AS notice1_at, NULL AS notice2_at";
  const tripActive = withState ? "AND COALESCE(t.lifecycle_status, 'active') = 'active'" : "";
  const tripActiveInner = withState ? "COALESCE(t2.lifecycle_status, 'active') = 'active'" : "1 = 1";
  const orgTrip = opts.organizationId ? "AND t.organization_id = @org" : "";
  const orgMission = opts.organizationId ? "AND m.organization_id = @org" : "";
  return `
SELECT 'trip' AS kind, t.id AS id, ${tripRef} AS ref, t.organization_id AS organization_id, t.mission_id AS mission_id,
       COALESCE(NULLIF(trim(t.destination), ''), m.destination, '') AS destination,
       CASE WHEN trim(COALESCE(t.departed_at, '')) <> '' THEN 1 ELSE 0 END AS departed,
       t.expected_return_at AS expected_return_at, m.return_date AS mission_return_date,
       m.departure_date AS mission_departure_date, t.planned_departure_date AS planned_departure_date,
       t.checkout_at AS checkout_at, NULL AS return_date, NULL AS departure_date, ${tripState}
FROM trips t
LEFT JOIN missions m ON m.id = t.mission_id
WHERE (t.checkin_at IS NULL OR trim(t.checkin_at) = '')
  ${tripActive}
  AND (m.id IS NULL OR lower(COALESCE(m.lifecycle_status, 'active')) = 'active')
  ${orgTrip}
UNION ALL
SELECT 'mission', m.id, ${missionRef}, m.organization_id, m.id, COALESCE(m.destination, ''), 0,
       NULL, NULL, NULL, NULL, NULL, m.return_date, m.departure_date, ${missionState}
FROM missions m
WHERE lower(COALESCE(m.approval_status, '')) = 'approved'
  AND lower(COALESCE(m.lifecycle_status, 'active')) = 'active'
  AND lower(COALESCE(m.status, 'planned')) NOT IN (${CLOSED_MISSION_STATUSES})
  AND trim(COALESCE(m.trip_id, '')) = ''
  AND NOT EXISTS (
    SELECT 1 FROM trips t2
    WHERE t2.mission_id = m.id
      AND ((t2.checkin_at IS NOT NULL AND trim(t2.checkin_at) <> '') OR ${tripActiveInner})
  )
  ${orgMission}
`.trim();
}

function day(raw: string | null | undefined): Date | null {
  return parseDbTime(raw ?? null);
}

/** Row -> candidate; null when no planned end can be worked out. */
export function candidateFromRow(row: UnclosedRow): UnclosedCandidate | null {
  const plannedEnd =
    row.kind === "trip"
      ? plannedEndOfTrip(row)
      : plannedEndOfMission({ return_date: row.return_date, departure_date: row.departure_date });
  if (!plannedEnd) return null;
  return {
    kind: row.kind,
    id: String(row.id),
    ref: row.ref ?? null,
    organizationId: String(row.organization_id || ""),
    country: refCountry(row.organization_id),
    missionId: row.mission_id ? String(row.mission_id) : null,
    destination: String(row.destination || ""),
    departed: Number(row.departed) === 1,
    plannedEnd,
    state: {
      ...EMPTY_UNCLOSED_STATE,
      firstNoticeAt: day(row.first_notice_at),
      restartAt: day(row.restart_at),
      notice1At: day(row.notice1_at),
      notice2At: day(row.notice2_at),
    },
  };
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

/** All unclosed candidates, optionally for one organization. Read-only. */
export function loadUnclosedCandidates(db: Database.Database, opts: { organizationId?: string } = {}): UnclosedCandidate[] {
  const withState = hasColumn(db, "trips", "unclosed_notice1_at") && hasColumn(db, "trips", "lifecycle_status");
  const withRef = hasColumn(db, "trips", "ref") && hasColumn(db, "missions", "ref");
  const sql = unclosedCandidatesSql({ withState, withRef, organizationId: !!opts.organizationId });
  const rows = (opts.organizationId
    ? db.prepare(sql).all({ org: opts.organizationId })
    : db.prepare(sql).all()) as UnclosedRow[];
  const out: UnclosedCandidate[] = [];
  for (const row of rows) {
    const c = candidateFromRow(row);
    if (c) out.push(c);
  }
  return out;
}

/** Display + notification details for one candidate (read from the DB, never exported by the dry-run). */
export interface UnclosedItemDetail {
  title: string;
  destination: string;
  requesterId: string;
  requesterName: string;
  driverEmail: string | null;
  driverName: string;
}

export function loadItemDetail(db: Database.Database, c: UnclosedCandidate): UnclosedItemDetail {
  if (c.kind === "trip") {
    const row = db
      .prepare(
        `SELECT t.destination, t.driver_name, d.email AS driver_email,
                m.title, m.created_by_id, m.created_by_name
         FROM trips t
         LEFT JOIN missions m ON m.id = t.mission_id
         LEFT JOIN ehs_approved_drivers d ON d.id = t.driver_id
         WHERE t.id = ?`,
      )
      .get(c.id) as Record<string, string | null> | undefined;
    return {
      title: String(row?.title || row?.destination || ""),
      destination: String(row?.destination || c.destination || ""),
      requesterId: String(row?.created_by_id || ""),
      requesterName: String(row?.created_by_name || ""),
      driverEmail: String(row?.driver_email || "").trim().toLowerCase() || null,
      driverName: String(row?.driver_name || ""),
    };
  }
  const row = db
    .prepare("SELECT title, destination, created_by_id, created_by_name FROM missions WHERE id = ?")
    .get(c.id) as Record<string, string | null> | undefined;
  return {
    title: String(row?.title || row?.destination || ""),
    destination: String(row?.destination || c.destination || ""),
    requesterId: String(row?.created_by_id || ""),
    requesterName: String(row?.created_by_name || ""),
    driverEmail: null,
    driverName: "",
  };
}
