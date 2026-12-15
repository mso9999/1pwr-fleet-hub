/**
 * Human-readable references for trips and missions, modeled on the PR system
 * (e.g. `260918-T012-TOS-LS`):  YYMMDD-<kind><seq>-<DEST>-<CC>
 *
 *  - YYMMDD : CREATION date in the organization's local timezone
 *             (Africa/Maseru LS, Africa/Lusaka ZM, Africa/Porto-Novo BJ).
 *             Creation date (not departure date) is used so a reference is
 *             stable when a request is re-planned. It is fixed at creation.
 *  - kind   : T (trip) or M (mission)
 *  - seq    : per-(kind, country) running sequence in creation order,
 *             zero-padded to 3 digits, grows past 999 naturally
 *  - DEST   : primary destination site code (see pickDest); fixed at creation
 *  - CC     : LS / ZM / BJ
 *
 * UUID/hex ids remain the primary keys; `ref` is a stored, UNIQUE, nullable column.
 * Pure helpers first, DB helpers (allocator, backfill, lookup) below.
 */
import type Database from "better-sqlite3";
import { resolveCountry } from "@/lib/countryRegistry";
import { orgHqSiteCode } from "@/lib/org-hq-site";

export type RefKind = "T" | "M";
export type RefCountry = "LS" | "ZM" | "BJ";

export const REF_TABLE: Record<RefKind, "trips" | "missions"> = { T: "trips", M: "missions" };

const TIMEZONES: Record<RefCountry, string> = {
  LS: "Africa/Maseru",
  ZM: "Africa/Lusaka",
  BJ: "Africa/Porto-Novo",
};

const REF_RE = /^(\d{6})-([TM])(\d{3,})-([A-Z0-9]{1,5})-(LS|ZM|BJ)$/;

export interface ParsedRef {
  date: string;
  kind: RefKind;
  seq: number;
  dest: string;
  cc: RefCountry;
}

/** Map an organization id (or country code/alias) to LS/ZM/BJ. Unknown -> LS (the app's default org). */
export function refCountry(organizationOrCountry: string | null | undefined): RefCountry {
  const code = resolveCountry(organizationOrCountry);
  return code === "ZM" || code === "BJ" ? code : "LS";
}

/** Parse a DB/ISO timestamp. SQLite `datetime('now')` strings have no zone and are UTC. */
export function parseDbTimestamp(raw: string | Date | null | undefined): Date | null {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)
    ? `${s.replace(" ", "T")}Z`
    : /^\d{4}-\d{2}-\d{2}$/.test(s)
      ? `${s}T12:00:00Z`
      : s;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** YYMMDD of `when` in the country's local timezone. */
export function refDateStamp(when: string | Date | null | undefined, cc: RefCountry): string {
  const d = parseDbTimestamp(when) ?? new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONES[cc],
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year").slice(-2)}${get("month")}${get("day")}`;
}

/** Uppercase alphanumerics only, max 5 chars; "" if nothing usable. */
export function sanitizeDest(raw: string | null | undefined): string {
  return String(raw ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 5);
}

export function buildRef(p: { date: string; kind: RefKind; seq: number; dest: string; cc: RefCountry }): string {
  const dest = sanitizeDest(p.dest) || "HQ";
  return `${p.date}-${p.kind}${String(Math.max(1, Math.floor(p.seq))).padStart(3, "0")}-${dest}-${p.cc}`;
}

export function parseRef(raw: string | null | undefined): ParsedRef | null {
  const m = REF_RE.exec(String(raw ?? "").trim().toUpperCase());
  if (!m) return null;
  return { date: m[1], kind: m[2] as RefKind, seq: parseInt(m[3], 10), dest: m[4], cc: m[5] as RefCountry };
}

/** Short hex id for muted/secondary display only. */
export function shortId(id: string | null | undefined): string {
  return String(id ?? "").slice(0, 8);
}

/** Primary label: the reference; falls back to the short hex id for any legacy row still without one. */
export function refLabel(row: { ref?: string | null; id?: string | null }): string {
  return (row.ref && row.ref.trim()) || shortId(row.id);
}

/* ---------- DEST selection ---------- */

export interface SiteIndexEntry {
  code: string;
  label: string;
}

/** Resolve free text (a site code or label) to a site code; null when it matches no known site. */
export function resolveSiteCode(sites: SiteIndexEntry[], text: string | null | undefined): string | null {
  const t = String(text ?? "").trim().toLowerCase();
  if (!t) return null;
  const byCode = sites.find((s) => s.code.trim().toLowerCase() === t);
  if (byCode) return byCode.code;
  const byLabel = sites.find((s) => s.label.trim().toLowerCase() === t);
  if (byLabel) return byLabel.code;
  // "Tosing (TOS)" style labels
  const paren = /\(([^)]+)\)\s*$/.exec(t);
  if (paren) {
    const inner = sites.find((s) => s.code.trim().toLowerCase() === paren[1].trim());
    if (inner) return inner.code;
  }
  return null;
}

function toCode(sites: SiteIndexEntry[], text: string | null | undefined): string {
  const resolved = resolveSiteCode(sites, text);
  if (resolved) return sanitizeDest(resolved);
  return sanitizeDest(text); // unknown free text: best-effort alphanumeric prefix
}

/**
 * DEST segment.
 *  - Drop stops at the departure site and at HQ (return legs) when other places remain.
 *  - Nothing left (trip stays at HQ / single unclear site): "HQ".
 *  - One distinct destination: its site code.
 *  - Several distinct destinations: the declared destination if it is the final stop, else "MULTI".
 */
export function pickDest(input: {
  sites: SiteIndexEntry[];
  hqCode: string;
  departureLocation?: string | null;
  destination?: string | null;
  stops?: Array<string | null | undefined>;
}): string {
  const { sites } = input;
  const hq = sanitizeDest(input.hqCode);
  const origin = toCode(sites, input.departureLocation);
  const stopTexts = (input.stops ?? []).map((s) => String(s ?? "").trim()).filter(Boolean);
  const texts = stopTexts.length > 0 ? stopTexts : [String(input.destination ?? "").trim()].filter(Boolean);
  const codes: string[] = [];
  for (const t of texts) {
    const c = toCode(sites, t);
    if (!c || c === "HQ" || c === hq || c === origin) continue;
    if (!codes.includes(c)) codes.push(c);
  }
  if (codes.length === 0) return "HQ";
  if (codes.length === 1) return codes[0];
  const declared = toCode(sites, input.destination);
  return declared && declared === codes[codes.length - 1] ? declared : "MULTI";
}

/* ---------- DB: schema, allocator, backfill, lookup ---------- */

function hasTable(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name));
}

/** Adds nullable `ref` + UNIQUE index to trips/missions and the high-water counter table. Idempotent. */
export function ensureHumanRefSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS human_ref_counters (
    kind TEXT NOT NULL, cc TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, cc)
  )`);
  for (const table of ["trips", "missions"] as const) {
    if (!hasTable(db, table)) continue;
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "ref")) db.exec(`ALTER TABLE ${table} ADD COLUMN ref TEXT DEFAULT NULL`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_ref ON ${table}(ref)`);
  }
}

export function loadSiteIndex(db: Database.Database, organizationId: string): SiteIndexEntry[] {
  try {
    return db
      .prepare(
        `SELECT code, label FROM reference_data
         WHERE organization_id = ? AND type = 'site' AND active = 1 ORDER BY sort_order, code`
      )
      .all(String(organizationId || "").toLowerCase()) as SiteIndexEntry[];
  } catch {
    return [];
  }
}

function maxSeqInTable(db: Database.Database, kind: RefKind, cc: RefCountry): number {
  const table = REF_TABLE[kind];
  // ref = YYMMDD-<kind><seq>-DEST-CC ; seq starts at char 9
  const row = db
    .prepare(
      `SELECT MAX(CAST(substr(ref, 9, instr(substr(ref, 9), '-') - 1) AS INTEGER)) AS m
       FROM ${table} WHERE ref LIKE ? AND ref LIKE ?`
    )
    .get(`______-${kind}%`, `%-${cc}`) as { m: number | null } | undefined;
  return row?.m ?? 0;
}

/**
 * In-memory sequence cursor for bulk allocation inside one transaction: the (kind, country) maximum is read
 * once, then incremented in memory; `flush` writes the high-water counters back. Yields the same numbers as
 * calling nextSeq per row, without rescanning the table each time.
 */
class SeqCursor {
  private last = new Map<string, number>();

  next(db: Database.Database, kind: RefKind, cc: RefCountry): number {
    const key = `${kind}|${cc}`;
    let cur = this.last.get(key);
    if (cur === undefined) {
      const row = db.prepare("SELECT last_seq FROM human_ref_counters WHERE kind = ? AND cc = ?").get(kind, cc) as
        | { last_seq: number }
        | undefined;
      cur = Math.max(row?.last_seq ?? 0, maxSeqInTable(db, kind, cc));
    }
    cur += 1;
    this.last.set(key, cur);
    return cur;
  }

  flush(db: Database.Database): void {
    const upsert = db.prepare(
      `INSERT INTO human_ref_counters (kind, cc, last_seq) VALUES (?, ?, ?)
       ON CONFLICT(kind, cc) DO UPDATE SET last_seq = excluded.last_seq`
    );
    for (const [key, seq] of this.last) {
      const [kind, cc] = key.split("|");
      upsert.run(kind, cc, seq);
    }
  }
}

/**
 * Next sequence for (kind, country): max(existing refs, high-water counter) + 1.
 * Must run inside the caller's write transaction (see allocateRef); the counter is bumped
 * so a deleted newest row never lets a number be reused.
 */
function nextSeq(db: Database.Database, kind: RefKind, cc: RefCountry, cursor?: SeqCursor): number {
  if (cursor) return cursor.next(db, kind, cc);
  const row = db.prepare("SELECT last_seq FROM human_ref_counters WHERE kind = ? AND cc = ?").get(kind, cc) as
    | { last_seq: number }
    | undefined;
  const next = Math.max(row?.last_seq ?? 0, maxSeqInTable(db, kind, cc)) + 1;
  db.prepare(
    `INSERT INTO human_ref_counters (kind, cc, last_seq) VALUES (?, ?, ?)
     ON CONFLICT(kind, cc) DO UPDATE SET last_seq = excluded.last_seq`
  ).run(kind, cc, next);
  return next;
}

/**
 * Allocate a unique reference. Transaction-safe: opens an IMMEDIATE transaction unless the caller
 * already is in one (then the caller's transaction provides atomicity; call this before other writes
 * in a deferred transaction so the write lock is taken first).
 */
export function allocateRef(
  db: Database.Database,
  p: { kind: RefKind; organizationId: string; createdAt?: string | Date | null; dest: string },
  cursor?: SeqCursor
): string {
  const cc = refCountry(p.organizationId);
  return withWriteLock(db, p.kind, cc, () =>
    buildRef({ date: refDateStamp(p.createdAt, cc), kind: p.kind, seq: nextSeq(db, p.kind, cc, cursor), dest: p.dest, cc })
  );
}

/** Run `fn` holding the write lock: IMMEDIATE tx, or (inside the caller's tx) a no-op write first so a deferred tx upgrades before reading. */
function withWriteLock<T>(db: Database.Database, kind: RefKind, cc: RefCountry, fn: () => T): T {
  if (!db.inTransaction) return db.transaction(fn).immediate();
  db.prepare("INSERT OR IGNORE INTO human_ref_counters (kind, cc, last_seq) VALUES (?, ?, 0)").run(kind, cc);
  return fn();
}

/** DEST for a mission-like input, resolving site labels/codes through reference_data. */
export function destForOrg(
  db: Database.Database,
  organizationId: string,
  input: { departureLocation?: string | null; destination?: string | null; stops?: Array<string | null | undefined> }
): string {
  return pickDest({
    sites: loadSiteIndex(db, organizationId),
    hqCode: orgHqSiteCode(db, organizationId),
    ...input,
  });
}

/** A trip created from a mission shares that mission's DEST so the two references read alike. */
export function destForTrip(
  db: Database.Database,
  organizationId: string,
  input: { departureLocation?: string | null; destination?: string | null; missionId?: string | null; stops?: Array<string | null | undefined> }
): string {
  if (input.missionId) {
    const m = db.prepare("SELECT ref FROM missions WHERE id = ?").get(input.missionId) as { ref?: string | null } | undefined;
    const parsed = parseRef(m?.ref);
    if (parsed) return parsed.dest;
  }
  return destForOrg(db, organizationId, input);
}

export function allocateMissionRef(
  db: Database.Database,
  p: {
    organizationId: string;
    createdAt?: string | Date | null;
    departureLocation?: string | null;
    destination?: string | null;
    stops?: Array<string | null | undefined>;
  },
  cursor?: SeqCursor
): string {
  return withWriteLock(db, "M", refCountry(p.organizationId), () =>
    allocateRef(
      db,
      {
        kind: "M",
        organizationId: p.organizationId,
        createdAt: p.createdAt,
        dest: destForOrg(db, p.organizationId, p),
      },
      cursor
    )
  );
}

export function allocateTripRef(
  db: Database.Database,
  p: {
    organizationId: string;
    createdAt?: string | Date | null;
    departureLocation?: string | null;
    destination?: string | null;
    missionId?: string | null;
    stops?: Array<string | null | undefined>;
  },
  cursor?: SeqCursor
): string {
  return withWriteLock(db, "T", refCountry(p.organizationId), () =>
    allocateRef(
      db,
      {
        kind: "T",
        organizationId: p.organizationId,
        createdAt: p.createdAt,
        dest: destForTrip(db, p.organizationId, p),
      },
      cursor
    )
  );
}

export interface BackfillResult {
  missions: number;
  trips: number;
}

/**
 * Deterministic, idempotent backfill. Only rows with NULL ref are touched, ordered by
 * (creation time, id); sequences continue after the existing max. Missions first so trips
 * created from a mission can inherit its DEST. A second run changes nothing.
 */
export function backfillHumanRefs(db: Database.Database): BackfillResult {
  const result: BackfillResult = { missions: 0, trips: 0 };
  const hasMissions = hasTable(db, "missions");
  const hasTrips = hasTable(db, "trips");
  const pendingM = hasMissions ? (db.prepare("SELECT 1 FROM missions WHERE ref IS NULL AND COALESCE(notes, '') NOT LIKE '%[fleet-hub tutorial sandbox]%' LIMIT 1").get() as unknown) : null;
  const pendingT = hasTrips ? (db.prepare("SELECT 1 FROM trips WHERE ref IS NULL LIMIT 1").get() as unknown) : null;
  if (!pendingM && !pendingT) return result;

  const tx = db.transaction(() => {
    const cursor = new SeqCursor();
    if (pendingM) {
      const rows = db
        .prepare("SELECT id, organization_id, created_at, departure_location, destination FROM missions WHERE ref IS NULL AND COALESCE(notes, '') NOT LIKE '%[fleet-hub tutorial sandbox]%'")
        .all() as Array<{ id: string; organization_id: string; created_at: string; departure_location: string; destination: string }>;
      const stopsStmt = db.prepare("SELECT location FROM mission_stops WHERE mission_id = ? ORDER BY stop_order");
      const upd = db.prepare("UPDATE missions SET ref = ? WHERE id = ? AND ref IS NULL");
      for (const r of sortByCreation(rows, (x) => x.created_at)) {
        const stops = (stopsStmt.all(r.id) as Array<{ location: string }>).map((s) => s.location);
        const ref = allocateMissionRef(db, {
          organizationId: r.organization_id,
          createdAt: r.created_at,
          departureLocation: r.departure_location,
          destination: r.destination,
          stops,
        }, cursor);
        upd.run(ref, r.id);
        result.missions += 1;
      }
    }
    if (pendingT) {
      const rows = db
        .prepare("SELECT id, organization_id, checkout_at, departure_location, destination, mission_id FROM trips WHERE ref IS NULL")
        .all() as Array<{ id: string; organization_id: string; checkout_at: string; departure_location: string; destination: string; mission_id: string | null }>;
      const upd = db.prepare("UPDATE trips SET ref = ? WHERE id = ? AND ref IS NULL");
      for (const r of sortByCreation(rows, (x) => x.checkout_at)) {
        const ref = allocateTripRef(db, {
          organizationId: r.organization_id,
          createdAt: r.checkout_at,
          departureLocation: r.departure_location,
          destination: r.destination,
          missionId: r.mission_id,
        }, cursor);
        upd.run(ref, r.id);
        result.trips += 1;
      }
    }
    cursor.flush(db);
  });
  tx.immediate();
  return result;
}

let humanRefMigrationFailed = false;

/** Test hook: simulates a fresh process start (a failed migration is retried only then). */
export function resetHumanRefMigrationState(): void {
  humanRefMigrationFailed = false;
}

/**
 * Schema + backfill step run from getDb(). If it throws (the backfill transaction rolls back) it logs once and is
 * not retried by later getDb() calls in this process; the next process start retries.
 */
export function runHumanRefMigration(db: Database.Database): void {
  if (humanRefMigrationFailed) return;
  try {
    ensureHumanRefSchema(db);
    backfillHumanRefs(db);
  } catch (err) {
    humanRefMigrationFailed = true;
    console.error('[db] migration "migrateHumanRefs" failed; not retrying in this process:', err);
  }
}

function sortByCreation<T extends { id: string }>(rows: T[], created: (r: T) => string): T[] {
  const key = (r: T) => parseDbTimestamp(created(r))?.getTime() ?? 0;
  return [...rows].sort((a, b) => key(a) - key(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Resolve a path/query identifier (UUID or human reference) to the row id; unknown refs return null. */
export function resolveRefToId(db: Database.Database, kind: RefKind, identifier: string): string | null {
  const parsed = parseRef(identifier);
  if (!parsed) return identifier || null;
  if (parsed.kind !== kind) return null;
  const row = db.prepare(`SELECT id FROM ${REF_TABLE[kind]} WHERE ref = ?`).get(identifier.trim().toUpperCase()) as
    | { id: string }
    | undefined;
  return row?.id ?? null;
}

/** SQL fragment + params for list searches: matches reference, full id, or partial id (case-insensitive). */
export function refSearchClause(column: { ref: string; id: string }, q: string): { sql: string; params: string[] } {
  const like = `%${q.trim().toLowerCase().replace(/[%_]/g, (c) => `\\${c}`)}%`;
  return {
    sql: `(LOWER(COALESCE(${column.ref}, '')) LIKE ? ESCAPE '\\' OR LOWER(${column.id}) LIKE ? ESCAPE '\\')`,
    params: [like, like],
  };
}

/** For `[id]` routes: accept a UUID or a human reference. Unknown refs fall through unchanged (the route then 404s). */
export function resolveIdParam(db: Database.Database, kind: RefKind, raw: string): string {
  return resolveRefToId(db, kind, raw) ?? raw;
}
