/**
 * Columns for the unclosed trip/mission auto-archive (see unclosed-archive.ts). Idempotent;
 * tables that do not exist yet are skipped. Nothing here ever drops or rewrites a row.
 */
import type Database from "better-sqlite3";

const UNCLOSED_COLUMNS = [
  "unclosed_first_notice_at",
  "unclosed_restart_at",
  "unclosed_notice1_at",
  "unclosed_notice2_at",
  "unclosed_archived_at",
  "unclosed_prev_status",
] as const;

/** WhatsApp reminder state per item and stage: when delivered, and how many runs tried. */
const UNCLOSED_WA_COLUMNS = [
  ["unclosed_wa1_at", "TEXT DEFAULT NULL"],
  ["unclosed_wa2_at", "TEXT DEFAULT NULL"],
  ["unclosed_wa1_tries", "INTEGER NOT NULL DEFAULT 0"],
  ["unclosed_wa2_tries", "INTEGER NOT NULL DEFAULT 0"],
] as const;

function columnsOf(db: Database.Database, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
}

export function ensureUnclosedSchema(db: Database.Database): void {
  for (const table of ["trips", "missions"] as const) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(table);
    if (!exists) continue;
    const have = columnsOf(db, table);
    for (const col of UNCLOSED_COLUMNS) {
      if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT DEFAULT NULL`);
    }
    for (const [col, ddl] of UNCLOSED_WA_COLUMNS) {
      if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    }
    if (table === "trips") {
      if (!have.has("lifecycle_status")) db.exec("ALTER TABLE trips ADD COLUMN lifecycle_status TEXT NOT NULL DEFAULT 'active'");
      if (!have.has("cancelled_at")) db.exec("ALTER TABLE trips ADD COLUMN cancelled_at TEXT DEFAULT NULL");
      if (!have.has("cancel_reason")) db.exec("ALTER TABLE trips ADD COLUMN cancel_reason TEXT DEFAULT ''");
    }
  }
}
