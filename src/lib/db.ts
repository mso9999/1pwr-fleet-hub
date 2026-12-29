import { runHumanRefMigration } from "@/lib/human-ref";
import { ensureUnclosedSchema } from "@/lib/unclosed-schema";
import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { deactivateOrphanAliasOrgSites } from "./orphan-site-cleanup";
import { backfillApprovedMissionRouteBaselines } from "@/lib/mission-fuel-approval";

const DB_DIR = process.env.DB_PATH
  ? path.dirname(process.env.DB_PATH)
  : process.cwd();
const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), "fleet-hub.db");

if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

// Guard against the silent-empty-DB failure mode that caused the 2026-07
// vehicles outage: if DB_PATH is unset, the app resolves to cwd/fleet-hub.db,
// and a misconfigured deploy (pm2 --update-env with no DB_PATH in the shell)
// would create a fresh 0-byte file there and serve "no such table" on every
// query. Instead of silently using an empty/wrong DB, fail loudly so the
// health check and logs surface the misconfiguration.
//
// Empty file that WE just created (this boot, no schema yet) is fine on the
// very first run of a genuinely new deployment; what we refuse is opening an
// already-existing 0-byte file as if it were a real database.
if (fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).size === 0) {
  const msg =
    `[db] REFUSING to open ${DB_PATH}: it exists but is 0 bytes. ` +
    `This is the empty-shadow-DB failure mode (DB_PATH=${process.env.DB_PATH || "<unset>"}). ` +
    `Set DB_PATH to the real database (e.g. /var/www/fleet-hub/data/fleet-hub.db) ` +
    `and remove the empty file before restarting.`;
  console.error(msg);
  throw new Error(msg);
}
if (!process.env.DB_PATH) {
  console.warn(
    `[db] DB_PATH is unset — resolving to ${DB_PATH}. ` +
    `Production should set DB_PATH in .env (see deploy.yml); an unset value risks ` +
    `opening a stray cwd database after a misconfigured pm2 --update-env restart.`
  );
}

let db: Database.Database | null = null;
let schemaReady = false;

/**
 * Run a schema migration step in isolation. A thrown error in one migration
 * no longer aborts the rest of ensurePhase1Schema — historically a single
 * failing ALTER (e.g. an earlier mission_id back-fill) silently aborted every
 * later migration in the sequence, so columns added further down (such as
 * vehicles.is_synthetic) never landed, and SELECTs referencing them then
 * 500'd on every request. Each step is logged on failure so the operator
 * can see exactly which migration needs attention without losing the others.
 */
function safeMigrate(db: Database.Database, label: string, step: (db: Database.Database) => void): void {
  try {
    step(db);
  } catch (err) {
    console.error(`[db] migration "${label}" failed (continuing with remaining migrations):`, err);
  }
}

/**
 * Lightweight: guarantee vehicle_requests exists even if full Phase-1 DDL never ran.
 */
function ensureVehicleRequestsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicle_requests (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      requested_by_id TEXT NOT NULL DEFAULT '',
      requested_by_name TEXT NOT NULL DEFAULT '',
      requested_for TEXT NOT NULL DEFAULT '',
      vehicle_id TEXT DEFAULT NULL,
      assigned_vehicle_id TEXT DEFAULT NULL,
      purpose TEXT NOT NULL DEFAULT '',
      destination TEXT NOT NULL DEFAULT '',
      departure_date TEXT NOT NULL DEFAULT '',
      return_date TEXT NOT NULL DEFAULT '',
      passengers TEXT DEFAULT '',
      required_vehicle_class TEXT DEFAULT '',
      loadout_description TEXT DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'requested',
      approved_by_id TEXT DEFAULT '',
      approved_by_name TEXT DEFAULT '',
      rejection_reason TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_vr_org ON vehicle_requests(organization_id);
    CREATE INDEX IF NOT EXISTS idx_vr_status ON vehicle_requests(status);
  `);
}

/**
 * Older DBs may have a partial vehicle_requests table; CREATE TABLE IF NOT EXISTS does not add columns.
 * Aligns schema with ensureVehicleRequestsTable so API queries (ORDER BY priority, JOIN assigned_vehicle_id, …) work.
 */
function migrateVehicleRequestsSchema(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vehicle_requests' LIMIT 1")
    .get();
  if (!exists) return;

  const cols = db.prepare("PRAGMA table_info(vehicle_requests)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    ["organization_id", "TEXT NOT NULL DEFAULT '1pwr_lesotho'"],
    ["requested_by_id", "TEXT NOT NULL DEFAULT ''"],
    ["requested_by_name", "TEXT NOT NULL DEFAULT ''"],
    ["requested_for", "TEXT NOT NULL DEFAULT ''"],
    ["vehicle_id", "TEXT DEFAULT NULL"],
    ["assigned_vehicle_id", "TEXT DEFAULT NULL"],
    ["purpose", "TEXT NOT NULL DEFAULT ''"],
    ["destination", "TEXT NOT NULL DEFAULT ''"],
    ["departure_date", "TEXT NOT NULL DEFAULT ''"],
    ["return_date", "TEXT NOT NULL DEFAULT ''"],
    ["passengers", "TEXT DEFAULT ''"],
    ["required_vehicle_class", "TEXT DEFAULT ''"],
    ["loadout_description", "TEXT DEFAULT ''"],
    ["priority", "TEXT NOT NULL DEFAULT 'normal'"],
    ["status", "TEXT NOT NULL DEFAULT 'requested'"],
    ["approved_by_id", "TEXT DEFAULT ''"],
    ["approved_by_name", "TEXT DEFAULT ''"],
    ["rejection_reason", "TEXT DEFAULT ''"],
    ["notes", "TEXT DEFAULT ''"],
    ["created_at", "TEXT NOT NULL DEFAULT ''"],
    ["updated_at", "TEXT NOT NULL DEFAULT ''"],
    ["estimated_route_km", "REAL"],
    ["estimated_fuel_liters", "REAL"],
    ["fuel_efficiency_l_per_100km", "REAL"],
    /** Rest & recuperation / travel policy sign-off (aligned with PR travel workflow). */
    ["rr_status", "TEXT NOT NULL DEFAULT 'na'"],
    /** EHS register operator who will drive (canonical row id for this org). */
    ["designated_operator_id", "TEXT DEFAULT NULL"],
  ];

  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE vehicle_requests ADD COLUMN ${col} ${def}`);
    }
  }
}

/**
 * Ensures phase-1 vehicle columns and tables exist. Idempotent and safe to run on every getDb().
 * Fixes "no such column: pool" / "no such table: scheduled_maintenance" when an older DB missed migrations.
 */
function ensurePersonalVehicleReimbursementTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS personal_vehicle_reimbursement_requests (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      trip_date TEXT NOT NULL DEFAULT '',
      requested_by_id TEXT NOT NULL DEFAULT '',
      requested_by_name TEXT NOT NULL DEFAULT '',
      destination TEXT NOT NULL DEFAULT '',
      trip_reason TEXT NOT NULL DEFAULT '',
      personal_vehicle_justification TEXT NOT NULL DEFAULT '',
      rate_band TEXT NOT NULL,
      fee_type TEXT NOT NULL,
      total_km REAL,
      reimbursement_lsl REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'LSL',
      rate_snapshot_json TEXT NOT NULL DEFAULT '{}',
      pool_operational_count_snapshot INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'submitted',
      approved_by_id TEXT DEFAULT '',
      approved_by_name TEXT DEFAULT '',
      approved_at TEXT DEFAULT '',
      rejection_reason TEXT DEFAULT '',
      finance_reference TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      mission_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_pvr_org ON personal_vehicle_reimbursement_requests(organization_id);
    CREATE INDEX IF NOT EXISTS idx_pvr_status ON personal_vehicle_reimbursement_requests(status);
  `);
}

function migratePersonalVehicleReimbursementSchema(db: Database.Database): void {
  const exists = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_vehicle_reimbursement_requests' LIMIT 1"
    )
    .get();
  if (!exists) return;

  const cols = db.prepare("PRAGMA table_info(personal_vehicle_reimbursement_requests)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    ["finance_reference", "TEXT DEFAULT ''"],
    ["notes", "TEXT DEFAULT ''"],
    ["approved_at", "TEXT DEFAULT ''"],
    ["mission_id", "TEXT"],
  ];

  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE personal_vehicle_reimbursement_requests ADD COLUMN ${col} ${def}`);
    }
  }
}

function ensurePvrRateSettingsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pvr_rate_settings (
      organization_id TEXT PRIMARY KEY,
      full_per_km_lsl REAL NOT NULL,
      half_per_km_lsl REAL NOT NULL,
      hq_basis_km REAL NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_id TEXT NOT NULL DEFAULT '',
      updated_by_name TEXT NOT NULL DEFAULT ''
    );
  `);
}

/**
 * Idempotent: add mission columns expected by list/detail APIs. Legacy DBs (or a partially failed
 * ensurePhase1Schema) can miss columns while `CREATE TABLE IF NOT EXISTS` does nothing — that yields
 * `no such column` on SELECT and a 500 for `/api/missions`.
 */
export function ensureMissionsRowShape(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='missions' LIMIT 1")
    .get();
  if (!exists) return;

  const cols = db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    ["organization_id", "TEXT NOT NULL DEFAULT '1pwr_lesotho'"],
    ["title", "TEXT NOT NULL DEFAULT ''"],
    ["destination", "TEXT NOT NULL DEFAULT ''"],
    ["departure_date", "TEXT NOT NULL DEFAULT ''"],
    ["return_date", "TEXT NOT NULL DEFAULT ''"],
    ["mission_type", "TEXT NOT NULL DEFAULT 'other'"],
    ["passengers", "TEXT DEFAULT ''"],
    ["crew_size", "INTEGER NOT NULL DEFAULT 1"],
    ["personnel_manifest", "TEXT NOT NULL DEFAULT '[]'"],
    ["loadout_summary", "TEXT DEFAULT ''"],
    ["notes", "TEXT DEFAULT ''"],
    ["status", "TEXT NOT NULL DEFAULT 'planned'"],
    ["trip_id", "TEXT"],
    ["approval_status", "TEXT NOT NULL DEFAULT 'pending'"],
    ["approved_by_id", "TEXT DEFAULT ''"],
    ["approved_by_name", "TEXT DEFAULT ''"],
    ["approved_at", "TEXT DEFAULT NULL"],
    ["rejection_reason", "TEXT DEFAULT ''"],
    ["mission_profile", "TEXT NOT NULL DEFAULT 'local'"],
    ["trip_shape", "TEXT NOT NULL DEFAULT 'one_way'"],
    ["required_vehicle_class", "TEXT NOT NULL DEFAULT ''"],
    ["assigned_vehicle_id", "TEXT DEFAULT NULL"],
    ["rr_status", "TEXT NOT NULL DEFAULT 'na'"],
    ["assigned_at", "TEXT DEFAULT NULL"],
    ["assigned_by_id", "TEXT NOT NULL DEFAULT ''"],
    ["assigned_by_name", "TEXT NOT NULL DEFAULT ''"],
    ["lifecycle_status", "TEXT NOT NULL DEFAULT 'active'"],
    ["hr_request_id", "TEXT DEFAULT NULL"],
    ["hr_request_status", "TEXT DEFAULT NULL"],
    ["hr_sync_source", "TEXT DEFAULT NULL"],
    ["hr_source_updated_at", "TEXT DEFAULT NULL"],
    ["approval_source", "TEXT DEFAULT NULL"],
    ["created_by_id", "TEXT NOT NULL DEFAULT ''"],
    ["created_by_name", "TEXT NOT NULL DEFAULT ''"],
    ["created_at", "TEXT NOT NULL DEFAULT (datetime('now'))"],
    ["updated_at", "TEXT NOT NULL DEFAULT (datetime('now'))"],
  ];

  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE missions ADD COLUMN ${col} ${def}`);
    }
  }

  const names = new Set(
    (db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (names.has("org_id") && names.has("organization_id")) {
    db.prepare(
      `UPDATE missions SET organization_id = org_id
       WHERE trim(COALESCE(organization_id,'')) = '' AND trim(COALESCE(org_id,'')) != ''`
    ).run();
  }
}

/** Backfill crew_size from legacy free-text passengers (leading digits), default 1. Idempotent. */
export function migrateMissionsPersonnelManifest(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='missions' LIMIT 1")
    .get();
  if (!exists) return;
  const cols = db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "crew_size")) return;

  // Reset any NULL/0 crew_size to a sane default derived from passengers text, else 1.
  const rows = db
    .prepare(`SELECT id, passengers, crew_size FROM missions WHERE crew_size IS NULL OR crew_size < 1`)
    .all() as Array<{ id: string; passengers: string | null; crew_size: number | null }>;
  if (rows.length === 0) return;

  const parseCrew = (text: string | null): number => {
    const m = String(text || "").match(/\d+/);
    if (!m) return 1;
    const n = parseInt(m[0], 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  };
  const upd = db.prepare("UPDATE missions SET crew_size = ? WHERE id = ?");
  const tx = db.transaction(() => {
    for (const r of rows) upd.run(parseCrew(r.passengers), r.id);
  });
  try {
    tx();
  } catch (e) {
    console.warn("[db] migrateMissionsPersonnelManifest backfill (non-fatal):", e);
  }
}

/** Mission list JOINs `vehicles.code`; very old DBs may lack `code`. */
export function ensureVehiclesCodeColumn(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vehicles' LIMIT 1")
    .get();
  if (!exists) return;

  const cols = db.prepare("PRAGMA table_info(vehicles)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "code")) {
    db.exec(`ALTER TABLE vehicles ADD COLUMN code TEXT NOT NULL DEFAULT ''`);
  }
}

export function ensureMissionsTableAndVehicleRequestMissionId(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      title TEXT NOT NULL DEFAULT '',
      destination TEXT NOT NULL DEFAULT '',
      departure_location TEXT NOT NULL DEFAULT '',
      departure_date TEXT NOT NULL DEFAULT '',
      return_date TEXT NOT NULL DEFAULT '',
      mission_type TEXT NOT NULL DEFAULT 'other',
      passengers TEXT DEFAULT '',
      crew_size INTEGER NOT NULL DEFAULT 1,
      personnel_manifest TEXT NOT NULL DEFAULT '[]',
      loadout_summary TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'planned',
      trip_id TEXT,
      approval_status TEXT NOT NULL DEFAULT 'pending',
      approved_by_id TEXT DEFAULT '',
      approved_by_name TEXT DEFAULT '',
      approved_at TEXT DEFAULT NULL,
      rejection_reason TEXT DEFAULT '',
      mission_profile TEXT NOT NULL DEFAULT 'local',
      trip_shape TEXT NOT NULL DEFAULT 'one_way',
      required_vehicle_class TEXT NOT NULL DEFAULT '',
      assigned_vehicle_id TEXT DEFAULT NULL,
      rr_status TEXT NOT NULL DEFAULT 'na',
      assigned_at TEXT DEFAULT NULL,
      assigned_by_id TEXT NOT NULL DEFAULT '',
      assigned_by_name TEXT NOT NULL DEFAULT '',
      lifecycle_status TEXT NOT NULL DEFAULT 'active',
      assets_being_moved INTEGER NOT NULL DEFAULT 0,
      linked_manifest_ids TEXT NOT NULL DEFAULT '[]',
      hr_request_id TEXT DEFAULT NULL,
      hr_request_status TEXT DEFAULT NULL,
      hr_sync_source TEXT DEFAULT NULL,
      hr_source_updated_at TEXT DEFAULT NULL,
      approval_source TEXT DEFAULT NULL,
      transport_mode TEXT NOT NULL DEFAULT 'company_vehicle',
      public_transport_justification TEXT NOT NULL DEFAULT '',
      created_by_id TEXT NOT NULL DEFAULT '',
      created_by_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS mission_stops (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      stop_order INTEGER NOT NULL DEFAULT 1,
      location TEXT NOT NULL,
      load_out TEXT DEFAULT '',
      load_in TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_mission_stops_mission ON mission_stops(mission_id, stop_order);
    CREATE INDEX IF NOT EXISTS idx_missions_org ON missions(organization_id);
    CREATE INDEX IF NOT EXISTS idx_missions_org_status ON missions(organization_id, status);
    CREATE INDEX IF NOT EXISTS idx_missions_approval ON missions(organization_id, approval_status);
    -- NOTE: idx_missions_transport_mode is created AFTER migrateMissionsCentricAndReservations
    -- adds the transport_mode column, not here. Creating it in this block (which runs before
    -- the column-adding ALTER) throws "no such column: transport_mode" on legacy DBs and aborts
    -- the whole ensureMissionsTableAndVehicleRequestMissionId function — which then never reaches
    -- the ALTER that would have added the column. Self-perpetuating.
  `);

  safeMigrate(db, "ensureMissionsRowShape", ensureMissionsRowShape);
  safeMigrate(db, "migrateMissionsPersonnelManifest", migrateMissionsPersonnelManifest);

  // Ensure vehicle_requests.mission_id exists BEFORE migrateMissionsApprovalColumns, because its
  // back-fill UPDATE references vr.mission_id. On legacy DBs the old order threw here, the rest
  // of ensurePhase1Schema aborted, and SELECTs against vr.mission_id then 500'd. Wrapped in
  // safeMigrate so a failure here can no longer abort the later migrations below it (notably
  // migratePublicTransportSentinelVehicles, which adds vehicles.is_synthetic).
  safeMigrate(db, "vehicle_requests.mission_id", (d) => {
    const vrCols = d.prepare("PRAGMA table_info(vehicle_requests)").all() as Array<{ name: string }>;
    const vrHas = (col: string) => vrCols.some((c) => c.name === col);
    if (!vrHas("mission_id")) {
      d.exec(`ALTER TABLE vehicle_requests ADD COLUMN mission_id TEXT REFERENCES missions(id)`);
    }
    d.exec(`CREATE INDEX IF NOT EXISTS idx_vr_mission ON vehicle_requests(mission_id)`);
  });

  safeMigrate(db, "migrateMissionsApprovalColumns", migrateMissionsApprovalColumns);
  safeMigrate(db, "migrateStaleApprovalColumns", migrateStaleApprovalColumns);
  safeMigrate(db, "migrateMissionsCentricAndReservations", migrateMissionsCentricAndReservations);
  // Now that migrateMissionsCentricAndReservations has added the transport_mode column
  // (via guarded ALTER), create its index. Doing this earlier (in the CREATE TABLE block
  // above) throws on legacy DBs that pre-date the column — see the NOTE up there.
  safeMigrate(db, "idx_missions_transport_mode", (d) => {
    const mCols = d.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>;
    if (mCols.some((c) => c.name === "transport_mode")) {
      d.exec(`CREATE INDEX IF NOT EXISTS idx_missions_transport_mode ON missions(transport_mode)`);
    }
  });
  safeMigrate(db, "migratePublicTransportSentinelVehicles", migratePublicTransportSentinelVehicles);
  safeMigrate(db, "migrateMissionFuelBudget", migrateMissionFuelBudget);
  safeMigrate(db, "migrateDepartureCapacityShortfalls", migrateDepartureCapacityShortfalls);
}

/** One open "fleet cannot allocate" report per organization and departure day. */
function migrateDepartureCapacityShortfalls(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS departure_capacity_shortfalls (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      departure_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      reason TEXT NOT NULL DEFAULT '',
      flagged_by_id TEXT NOT NULL DEFAULT '',
      flagged_by_name TEXT NOT NULL DEFAULT '',
      flagged_at TEXT NOT NULL DEFAULT '',
      cleared_by_id TEXT NOT NULL DEFAULT '',
      cleared_by_name TEXT NOT NULL DEFAULT '',
      cleared_at TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_capacity_shortfall_open
      ON departure_capacity_shortfalls(organization_id, departure_date)
      WHERE status = 'open';
  `);
}

/**
 * Scenario B (2026-07): public-transport missions have no company vehicle,
 * but the trips table's `vehicle_id` column is NOT NULL with an FK to
 * vehicles(id). Rather than rebuild the trips table (risky — multiple
 * tables FK to trips.id with ON DELETE CASCADE), we seed one sentinel
 * "PUBLIC-TRANSPORT" vehicle per org. Public-transport trips reference
 * the sentinel; UI listings filter vehicles with code='PUBLIC-TRANSPORT'
 * out of operational vehicle pickers.
 *
 * The sentinel is seeded idempotently: re-running the migration is a
 * no-op once the row exists.
 */
function migratePublicTransportSentinelVehicles(db: Database.Database): void {
  const vExists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vehicles' LIMIT 1")
    .get();
  if (!vExists) return;

  // Add the `is_synthetic` flag column for older DBs. Fresh DBs get it
  // directly in the CREATE TABLE; existing DBs need ALTER. Do this BEFORE
  // the INSERT so the column is present when we write to it.
  const vCols = db.prepare("PRAGMA table_info(vehicles)").all() as Array<{ name: string }>;
  const vHas = (col: string) => vCols.some((c) => c.name === col);
  if (!vHas("is_synthetic")) {
    db.exec(`ALTER TABLE vehicles ADD COLUMN is_synthetic INTEGER NOT NULL DEFAULT 0`);
  }

  const orgs = db
    .prepare("SELECT id, country FROM organizations")
    .all() as Array<{ id: string; country?: string | null }>;
  const insertSentinel = db.prepare(`
    INSERT OR IGNORE INTO vehicles (
      id, organization_id, code, make, model, license_plate, status,
      registration_disc_expiry_date, asset_class, is_synthetic,
      created_at, updated_at
    ) VALUES (?, ?, 'PUBLIC-TRANSPORT', '(public transport)', '(public transport)', 'N/A',
              'operational', NULL, 'synthetic', 1,
              datetime('now'), datetime('now'))
  `);
  for (const org of orgs) {
    const sentinelId = `public_transport_${org.id}`;
    insertSentinel.run(sentinelId, org.id);
  }
}

/** Mission-centric workflow: columns on missions + vehicle_reservations + trips.mission_id; backfill from vehicle_requests. */
function migrateMissionsCentricAndReservations(db: Database.Database): void {
  const mExists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='missions' LIMIT 1")
    .get();
  if (!mExists) return;

  const mCols = db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>;
  const mHas = (col: string) => mCols.some((c) => c.name === col);

  const missionAdds: Array<[string, string]> = [
    /** Older DBs may have been created before trip_id / mission-centric columns; SELECTs assume these exist. */
    ["trip_id", "TEXT"],
    ["mission_profile", "TEXT NOT NULL DEFAULT 'local'"],
    ["trip_shape", "TEXT NOT NULL DEFAULT 'one_way'"],
    ["required_vehicle_class", "TEXT NOT NULL DEFAULT ''"],
    ["assigned_vehicle_id", "TEXT DEFAULT NULL"],
    ["rr_status", "TEXT NOT NULL DEFAULT 'na'"],
    ["assigned_at", "TEXT DEFAULT NULL"],
    ["assigned_by_id", "TEXT NOT NULL DEFAULT ''"],
    ["assigned_by_name", "TEXT NOT NULL DEFAULT ''"],
    ["lifecycle_status", "TEXT NOT NULL DEFAULT 'active'"],
    ["departure_location", "TEXT NOT NULL DEFAULT ''"],
    ["assets_being_moved", "INTEGER NOT NULL DEFAULT 0"],
    ["linked_manifest_ids", "TEXT NOT NULL DEFAULT '[]'"],
    /** Scenario B (2026-07): public-transport missions skip vehicle gates.
     *  `transport_mode` defaults to 'company_vehicle' so all pre-existing
     *  rows behave exactly as before. */
    ["transport_mode", "TEXT NOT NULL DEFAULT 'company_vehicle'"],
    ["public_transport_justification", "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of missionAdds) {
    if (!mHas(col)) {
      db.exec(`ALTER TABLE missions ADD COLUMN ${col} ${def}`);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS mission_stops (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      stop_order INTEGER NOT NULL DEFAULT 1,
      location TEXT NOT NULL,
      load_out TEXT DEFAULT '',
      load_in TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_mission_stops_mission ON mission_stops(mission_id, stop_order);

    CREATE TABLE IF NOT EXISTS vehicle_reservations (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL,
      mission_id TEXT NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      override_reason TEXT NOT NULL DEFAULT '',
      override_by_id TEXT NOT NULL DEFAULT '',
      override_by_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_vres_vehicle ON vehicle_reservations(vehicle_id, status);
    CREATE INDEX IF NOT EXISTS idx_vres_mission ON vehicle_reservations(mission_id);
    CREATE INDEX IF NOT EXISTS idx_vres_org_dates ON vehicle_reservations(organization_id, start_date, end_date);
  `);

  migrateTripsMissionId(db);

  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE missions
       SET trip_shape = 'one_way'
       WHERE trim(COALESCE(trip_shape,'')) = ''
          OR lower(trip_shape) NOT IN ('one_way','round_trip','multi_stop')`
    ).run();

    db.prepare(
      `
      UPDATE missions SET
        required_vehicle_class = COALESCE((
          SELECT vr.required_vehicle_class FROM vehicle_requests vr
          WHERE vr.mission_id = missions.id AND trim(COALESCE(vr.required_vehicle_class,'')) != ''
          ORDER BY vr.updated_at DESC LIMIT 1
        ), required_vehicle_class),
        rr_status = COALESCE((
          SELECT CASE lower(trim(vr.rr_status))
            WHEN 'pending' THEN 'pending' WHEN 'approved' THEN 'approved' ELSE 'na' END
          FROM vehicle_requests vr WHERE vr.mission_id = missions.id
          ORDER BY vr.updated_at DESC LIMIT 1
        ), rr_status)
      WHERE EXISTS (SELECT 1 FROM vehicle_requests vr2 WHERE vr2.mission_id = missions.id)
    `
    ).run();

    db.prepare(
      `
      UPDATE missions SET assigned_vehicle_id = (
        SELECT vr.assigned_vehicle_id FROM vehicle_requests vr
        WHERE vr.mission_id = missions.id
          AND vr.assigned_vehicle_id IS NOT NULL AND trim(vr.assigned_vehicle_id) != ''
        ORDER BY vr.updated_at DESC LIMIT 1
      ),
      assigned_at = COALESCE((
        SELECT vr.updated_at FROM vehicle_requests vr
        WHERE vr.mission_id = missions.id AND vr.status = 'assigned'
        ORDER BY vr.updated_at DESC LIMIT 1
      ), assigned_at),
      assigned_by_id = COALESCE((
        SELECT vr.approved_by_id FROM vehicle_requests vr
        WHERE vr.mission_id = missions.id AND vr.status = 'assigned'
        ORDER BY vr.updated_at DESC LIMIT 1
      ), assigned_by_id),
      assigned_by_name = COALESCE((
        SELECT vr.approved_by_name FROM vehicle_requests vr
        WHERE vr.mission_id = missions.id AND vr.status = 'assigned'
        ORDER BY vr.updated_at DESC LIMIT 1
      ), assigned_by_name)
      WHERE EXISTS (
        SELECT 1 FROM vehicle_requests vr WHERE vr.mission_id = missions.id AND vr.status = 'assigned'
      )
    `
    ).run();

    const rows = db
      .prepare(
        `
      SELECT m.id as mid, m.organization_id as org, m.assigned_vehicle_id as vid,
             m.departure_date as d0, m.return_date as r0
      FROM missions m
      WHERE m.assigned_vehicle_id IS NOT NULL AND trim(m.assigned_vehicle_id) != ''
        AND NOT EXISTS (SELECT 1 FROM vehicle_reservations vr WHERE vr.mission_id = m.id)
    `
      )
      .all() as Array<{ mid: string; org: string; vid: string; d0: string; r0: string }>;

    const ins = db.prepare(`
      INSERT INTO vehicle_reservations (
        id, organization_id, vehicle_id, mission_id, start_date, end_date, status,
        override_reason, override_by_id, override_by_name, created_at, updated_at
      ) VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, 'active', '', '', '', datetime('now'), datetime('now'))
    `);

    for (const row of rows) {
      const start = String(row.d0 || "").slice(0, 10) || new Date().toISOString().slice(0, 10);
      const ret = String(row.r0 || "").trim();
      const end = (ret ? ret.slice(0, 10) : start) || start;
      ins.run(row.org, row.vid, row.mid, start, end);
    }
  });
  try {
    tx();
  } catch (e) {
    console.warn("[db] migrateMissionsCentricAndReservations backfill (non-fatal):", e);
  }
}

function migrateTripsMissionId(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(trips)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "mission_id")) {
    db.exec(`ALTER TABLE trips ADD COLUMN mission_id TEXT DEFAULT NULL`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_trips_mission ON trips(mission_id)`);
}

/** PR mission approval workflow — older DBs created before approval columns. */
function migrateMissionsApprovalColumns(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='missions' LIMIT 1")
    .get();
  if (!exists) return;

  const cols = db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    ["approval_status", "TEXT NOT NULL DEFAULT 'pending'"],
    ["approved_by_id", "TEXT DEFAULT ''"],
    ["approved_by_name", "TEXT DEFAULT ''"],
    ["approved_at", "TEXT DEFAULT NULL"],
    ["rejection_reason", "TEXT DEFAULT ''"],
  ];

  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE missions ADD COLUMN ${col} ${def}`);
    }
  }

  db.prepare(
    `UPDATE missions SET approval_status = 'approved'
     WHERE EXISTS (SELECT 1 FROM vehicle_requests vr WHERE vr.mission_id = missions.id)`
  ).run();
}

function migrateStaleApprovalColumns(db: Database.Database): void {
  const add = (table: string, column: string) => {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1")
      .get(table);
    if (!exists) return;
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT DEFAULT ''`);
    }
  };
  add("missions", "stale_approval_warned_at");
  add("vehicle_requests", "stale_approval_warned_at");
  add("missions", "no_trip_warned_at");
  add("vehicle_requests", "stale_allocation_warned_at");
  const missionCols = db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>;
  if (missionCols.length > 0 && !missionCols.some((c) => c.name === "no_trip_warn_stage")) {
    db.exec("ALTER TABLE missions ADD COLUMN no_trip_warn_stage INTEGER NOT NULL DEFAULT 0");
  }
}

function ensureWhatsNewSeenTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS whats_new_seen (
      user_id TEXT NOT NULL,
      entry_slug TEXT NOT NULL,
      seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, entry_slug)
    );
    CREATE INDEX IF NOT EXISTS idx_whats_new_seen_user ON whats_new_seen(user_id);

    CREATE TABLE IF NOT EXISTS transport_mode_change_requests (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      organization_id TEXT NOT NULL,
      requested_mode TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_by_id TEXT NOT NULL DEFAULT '',
      requested_by_name TEXT NOT NULL DEFAULT '',
      reviewed_by_id TEXT NOT NULL DEFAULT '',
      reviewed_by_name TEXT NOT NULL DEFAULT '',
      reviewed_at TEXT DEFAULT NULL,
      review_reason TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_tmcr_mission ON transport_mode_change_requests(mission_id);
    CREATE INDEX IF NOT EXISTS idx_tmcr_org_status ON transport_mode_change_requests(organization_id, status);
  `);
}

/**
 * One-time, idempotent backfill of missions.departure_location from the linked
 * trip's departure_location. Only touches missions whose origin is still the
 * empty default AND that have a linked trip with a non-empty departure point.
 * Safe to run on every boot — once a mission has an origin it won't be touched
 * again. Missions without a linked trip keep the HQ default (rendered by the
 * UI's missionOriginLabel helper).
 */
function backfillMissionDepartureLocation(db: Database.Database): void {
  const tripsExists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trips' LIMIT 1")
    .get();
  if (!tripsExists) return;
  const missionsCols = db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>;
  if (!missionsCols.some((c) => c.name === "departure_location")) return;
  const result = db
    .prepare(
      `UPDATE missions
       SET departure_location = (
         SELECT t.departure_location
         FROM trips t
         WHERE t.id = missions.trip_id
       ), updated_at = datetime('now')
       WHERE missions.departure_location = ''
         AND missions.trip_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM trips t
           WHERE t.id = missions.trip_id
             AND COALESCE(t.departure_location, '') != ''
         )`
    )
    .run();
  if (result.changes > 0) {
    console.log(`[db] backfilled departure_location on ${result.changes} mission(s) from linked trips`);
  }
}

function ensurePhase1Schema(db: Database.Database): void {
  // Each step runs in isolation via safeMigrate so one failing migration
  // cannot silently abort the rest (see the helper's docstring above).
  safeMigrate(db, "ensureVehicleRequestsTable", ensureVehicleRequestsTable);
  safeMigrate(db, "migrateVehicleRequestsSchema", migrateVehicleRequestsSchema);
  safeMigrate(db, "ensureMissionsTableAndVehicleRequestMissionId", ensureMissionsTableAndVehicleRequestMissionId);
  safeMigrate(db, "ensurePersonalVehicleReimbursementTable", ensurePersonalVehicleReimbursementTable);
  safeMigrate(db, "migratePersonalVehicleReimbursementSchema", migratePersonalVehicleReimbursementSchema);
  safeMigrate(db, "ensurePvrRateSettingsTable", ensurePvrRateSettingsTable);
  safeMigrate(db, "migrateVehiclesPhase1", migrateVehiclesPhase1);
  safeMigrate(db, "migrateAssetClassCategories", migrateAssetClassCategories);
  safeMigrate(db, "migrateFieldIssueTicketing", migrateFieldIssueTicketing);
  safeMigrate(db, "migrateVehicleGpsSnapshots", migrateVehicleGpsSnapshots);
  safeMigrate(db, "migrateTripsPhase1", migrateTripsPhase1);
  safeMigrate(db, "migrateDriverVehicleChecksSchema", migrateDriverVehicleChecksSchema);
  safeMigrate(db, "migratePostDeploymentChecksSchema", migratePostDeploymentChecksSchema);
  safeMigrate(db, "migrateEhsApprovedDrivers", migrateEhsApprovedDrivers);
  safeMigrate(db, "migrateEhsOperatorRegister", migrateEhsOperatorRegister);
  safeMigrate(db, "migrateFmAppQuizPasses", migrateFmAppQuizPasses);
  safeMigrate(db, "ensureWhatsNewSeenTable", ensureWhatsNewSeenTable);
  safeMigrate(db, "backfillMissionDepartureLocation", backfillMissionDepartureLocation);
  safeMigrate(db, "migrateFleetMechanics", migrateFleetMechanics);
  safeMigrate(db, "migrateRecordMutationLog", migrateRecordMutationLog);
  safeMigrate(db, "migrateFleetLeadScopes", migrateFleetLeadScopes);
  safeMigrate(db, "migrateOrganizationsRouteOrigin", migrateOrganizationsRouteOrigin);
  safeMigrate(db, "migrateOrganizationsFuelDefaults", migrateOrganizationsFuelDefaults);
  safeMigrate(db, "migrateMissionFuelBudget", migrateMissionFuelBudget);
  safeMigrate(db, "migrateVehicleStatusEnforcement", migrateVehicleStatusEnforcement);
  safeMigrate(db, "migrateVehicleSecondment", migrateVehicleSecondment);

  // Table-existence check is a read, not a migration — keep it direct so a
  // missing-tables state is always detected and repaired regardless of which
  // migrations above may have thrown.
  const hasScheduledMaintenance = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_maintenance' LIMIT 1")
    .get();
  const hasVehicleRequests = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vehicle_requests' LIMIT 1")
    .get();
  if (!hasScheduledMaintenance || !hasVehicleRequests) {
    console.warn(
      "[db] Phase 1 tables missing — running createPhase1Tables (scheduled_maintenance, vehicle_requests, …)"
    );
    safeMigrate(db, "createPhase1Tables", createPhase1Tables);
  }

  safeMigrate(db, "migrateWorkOrdersPhase3", migrateWorkOrdersPhase3);
  safeMigrate(db, "migrateWorkOrderLaborPhase3", migrateWorkOrderLaborPhase3);
  safeMigrate(db, "migratePrCostCacheSchema", migratePrCostCacheSchema);
  safeMigrate(db, "migrateHumanRefs", runHumanRefMigration);
  safeMigrate(db, "ensureUnclosedSchema", ensureUnclosedSchema);
}

export function getDb(): Database.Database {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
  }
  if (!schemaReady) {
    try {
      initializeSchema(db);
      schemaReady = true;
    } catch (err) {
      console.error("[db] Schema initialization failed:", err);
      try {
        ensurePhase1Schema(db);
        schemaReady = true;
      } catch (repairErr) {
        console.error("[db] Phase 1 repair after init failure:", repairErr);
      }
    }
  }
  try {
    ensurePhase1Schema(db);
  } catch (err) {
    console.error("[db] ensurePhase1Schema:", err);
  }
  return db;
}

function initializeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      code TEXT NOT NULL UNIQUE,
      country TEXT NOT NULL DEFAULT 'LS',
      currency TEXT NOT NULL DEFAULT 'LSL',
      timezone_offset INTEGER NOT NULL DEFAULT 2,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      firebase_uid TEXT UNIQUE,
      email TEXT UNIQUE NOT NULL,
      first_name TEXT NOT NULL DEFAULT '',
      last_name TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'driver',
      department TEXT DEFAULT '',
      organization_id TEXT DEFAULT '',
      permission_level INTEGER DEFAULT 5,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      code TEXT NOT NULL,
      make TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      year INTEGER,
      license_plate TEXT DEFAULT '',
      vin TEXT DEFAULT '',
      engine_number TEXT DEFAULT '',
      asset_class TEXT NOT NULL DEFAULT '4wd',
      home_location TEXT NOT NULL DEFAULT 'HQ',
      current_location TEXT NOT NULL DEFAULT 'HQ',
      status TEXT NOT NULL DEFAULT 'operational',
      photo_url TEXT DEFAULT '',
      date_in_service TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      tracker_imei TEXT DEFAULT '',
      tracker_provider TEXT DEFAULT '',
      tracker_sim TEXT DEFAULT '',
      tracker_model TEXT DEFAULT '',
      tracker_install_date TEXT DEFAULT '',
      tracker_status TEXT DEFAULT 'unknown',
      registration_disc_expiry_date TEXT DEFAULT NULL,
      is_synthetic INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(organization_id, code)
    );

    CREATE TABLE IF NOT EXISTS reference_data (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      type TEXT NOT NULL,
      code TEXT NOT NULL,
      label TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      meta TEXT DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(organization_id, type, code)
    );

    CREATE TABLE IF NOT EXISTS trips (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      driver_id TEXT NOT NULL DEFAULT '',
      driver_name TEXT NOT NULL DEFAULT '',
      odo_start INTEGER NOT NULL,
      odo_end INTEGER,
      departure_location TEXT NOT NULL,
      destination TEXT NOT NULL,
      arrival_location TEXT DEFAULT '',
      mission_type TEXT NOT NULL DEFAULT 'other',
      trip_shape TEXT NOT NULL DEFAULT 'one_way',
      passengers TEXT DEFAULT '',
      load_out TEXT DEFAULT '',
      load_in TEXT DEFAULT '',
      checkout_at TEXT NOT NULL DEFAULT (datetime('now')),
      checkin_at TEXT,
      issues_observed TEXT DEFAULT '',
      distance INTEGER,
      source TEXT NOT NULL DEFAULT 'manual',
      planned_departure_date TEXT DEFAULT NULL,
      departed_at TEXT DEFAULT NULL,
      departure_confirmed_by_id TEXT DEFAULT '',
      departure_confirmed_by_name TEXT DEFAULT '',
      departure_discrepancy TEXT DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS trip_stops (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      stop_number INTEGER NOT NULL DEFAULT 1,
      location TEXT NOT NULL,
      arrived_at TEXT,
      departed_at TEXT,
      odo_reading INTEGER,
      load_out TEXT DEFAULT '',
      load_in TEXT DEFAULT '',
      notes TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS trip_drafts (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      created_by_id TEXT NOT NULL DEFAULT '',
      created_by_name TEXT NOT NULL DEFAULT '',
      mission_id TEXT DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'draft',
      expires_at TEXT NOT NULL DEFAULT (datetime('now', '+30 days')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_trip_drafts_org ON trip_drafts(organization_id, status);
    CREATE INDEX IF NOT EXISTS idx_trip_drafts_creator ON trip_drafts(created_by_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_trip_drafts_expiry ON trip_drafts(expires_at);

    CREATE TABLE IF NOT EXISTS inspections (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      inspector_id TEXT NOT NULL DEFAULT '',
      inspector_name TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'pre-departure',
      items TEXT NOT NULL DEFAULT '[]',
      overall_pass INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'manual',
      source_image_url TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS work_orders (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'corrective',
      priority TEXT NOT NULL DEFAULT 'medium',
      status TEXT NOT NULL DEFAULT 'submitted',
      assigned_to TEXT DEFAULT '',
      repair_location TEXT NOT NULL DEFAULT 'hq',
      third_party_shop TEXT DEFAULT '',
      reported_by TEXT DEFAULT '',
      validated_by TEXT DEFAULT '',
      closing_inspection_id TEXT DEFAULT NULL,
      odo_at_report INTEGER,
      total_labour_hours REAL DEFAULT 0,
      parts_cost REAL DEFAULT 0,
      labour_cost REAL DEFAULT 0,
      third_party_cost REAL DEFAULT 0,
      total_cost REAL DEFAULT 0,
      remarks TEXT DEFAULT '',
      downtime_start TEXT NOT NULL DEFAULT (datetime('now')),
      downtime_end TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS parts (
      id TEXT PRIMARY KEY,
      work_order_id TEXT NOT NULL REFERENCES work_orders(id),
      description TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_cost REAL,
      supplier TEXT DEFAULT '',
      pr_status TEXT NOT NULL DEFAULT 'needed',
      delivery_eta TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS work_order_status_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      from_status TEXT,
      to_status TEXT NOT NULL,
      changed_by_id TEXT DEFAULT '',
      changed_by_name TEXT DEFAULT '',
      reason TEXT DEFAULT '',
      changed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS work_order_labor (
      id TEXT PRIMARY KEY,
      work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      worker_name TEXT NOT NULL,
      worker_id TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'mechanic',
      hours REAL NOT NULL DEFAULT 0,
      rate_per_hour REAL DEFAULT 0,
      description TEXT DEFAULT '',
      work_date TEXT NOT NULL DEFAULT (date('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS work_order_po_links (
      id TEXT PRIMARY KEY,
      work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      pr_number TEXT NOT NULL DEFAULT '',
      po_number TEXT NOT NULL DEFAULT '',
      vendor TEXT DEFAULT '',
      description TEXT DEFAULT '',
      amount REAL DEFAULT 0,
      currency TEXT DEFAULT 'LSL',
      status TEXT NOT NULL DEFAULT 'pending',
      pr_system_url TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS vehicle_tracking_reports (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      report_date TEXT NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      total_distance_km REAL DEFAULT 0,
      total_trips INTEGER DEFAULT 0,
      total_driving_hours REAL DEFAULT 0,
      total_idle_hours REAL DEFAULT 0,
      max_speed_kmh REAL DEFAULT 0,
      avg_speed_kmh REAL DEFAULT 0,
      geofence_violations INTEGER DEFAULT 0,
      harsh_braking_events INTEGER DEFAULT 0,
      harsh_acceleration_events INTEGER DEFAULT 0,
      after_hours_usage_minutes INTEGER DEFAULT 0,
      fuel_consumed_liters REAL DEFAULT 0,
      start_location TEXT DEFAULT '',
      end_location TEXT DEFAULT '',
      report_source TEXT NOT NULL DEFAULT 'manual',
      raw_data TEXT DEFAULT '{}',
      notes TEXT DEFAULT '',
      generated_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS media_attachments (
      id TEXT PRIMARY KEY,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER DEFAULT 0,
      caption TEXT DEFAULT '',
      category TEXT DEFAULT 'general',
      uploaded_by_id TEXT DEFAULT '',
      uploaded_by_name TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_media_entity ON media_attachments(entity_type, entity_id);

    CREATE TABLE IF NOT EXISTS work_order_updates (
      id TEXT PRIMARY KEY,
      work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      update_type TEXT NOT NULL DEFAULT 'progress',
      note TEXT NOT NULL DEFAULT '',
      posted_by_id TEXT DEFAULT '',
      posted_by_name TEXT DEFAULT '',
      has_photos INTEGER NOT NULL DEFAULT 0,
      photo_count INTEGER DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_wo_updates ON work_order_updates(work_order_id);

    CREATE TABLE IF NOT EXISTS field_issue_reports (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      reported_by_id TEXT DEFAULT '',
      reported_by_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      severity TEXT NOT NULL DEFAULT 'medium',
      location TEXT NOT NULL DEFAULT '',
      odometer INTEGER,
      is_driveable INTEGER NOT NULL DEFAULT 1,
      photo_count INTEGER DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      work_order_id TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS status_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      old_status TEXT,
      new_status TEXT NOT NULL,
      changed_by TEXT DEFAULT '',
      changed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const steps: Array<[string, () => void]> = [
    ["migrateUsersSchema", () => migrateUsersSchema(db)],
    ["migrateInspectionsSchema", () => migrateInspectionsSchema(db)],
    ["migrateVehiclesPhase1", () => migrateVehiclesPhase1(db)],
    ["migrateAssetClassCategories", () => migrateAssetClassCategories(db)],
    ["migrateFieldIssueTicketing", () => migrateFieldIssueTicketing(db)],
    ["migrateVehicleGpsSnapshots", () => migrateVehicleGpsSnapshots(db)],
    ["migrateVehicleCheckOverrideApprovers", () => migrateVehicleCheckOverrideApprovers(db)],
    ["migrateEhsApprovedDrivers", () => migrateEhsApprovedDrivers(db)],
    ["migrateEhsOperatorRegister", () => migrateEhsOperatorRegister(db)],
    ["migrateFmAppQuizPasses", () => migrateFmAppQuizPasses(db)],
    ["migrateTransmissionScope", () => migrateTransmissionScope(db)],
    ["migrateWorkOrderFailureFields", () => migrateWorkOrderFailureFields(db)],
    ["migrateFleetMechanics", () => migrateFleetMechanics(db)],
    ["migrateRecordMutationLog", () => migrateRecordMutationLog(db)],
    ["migrateFleetLeadScopes", () => migrateFleetLeadScopes(db)],
    ["migrateVehicleStatusEnforcement", () => migrateVehicleStatusEnforcement(db)],
    ["migrateTripsPhase1", () => migrateTripsPhase1(db)],
    ["migrateTripOdometerReadings", () => migrateTripOdometerReadings(db)],
    ["migrateVehicleCountryChangeWorkflow", () => migrateVehicleCountryChangeWorkflow(db)],
    ["createPhase1Tables", () => createPhase1Tables(db)],
    ["migrateOrganizationsRouteOrigin", () => migrateOrganizationsRouteOrigin(db)],
    ["migrateOrganizationsFuelDefaults", () => migrateOrganizationsFuelDefaults(db)],
    ["migrateMissionFuelBudget", () => migrateMissionFuelBudget(db)],
    ["migrateWorkOrdersPhase3", () => migrateWorkOrdersPhase3(db)],
    ["migrateWorkOrderLaborPhase3", () => migrateWorkOrderLaborPhase3(db)],
    ["seedDefaultData", () => seedDefaultData(db)],
    // Idempotent: deactivates (never deletes) site rows filed under catalog-only
    // org ids such as `kuwala`, which no FM org can display. See orphan-site-cleanup.ts.
    [
      "deactivateOrphanAliasOrgSites",
      () => {
        const r = deactivateOrphanAliasOrgSites(db, { apply: true });
        if (r.deactivated > 0) {
          console.info(
            `[db] Deactivated ${r.deactivated} orphan site row(s) under ${r.orgIds.join(", ")}`
          );
        }
      },
    ],
  ];

  for (const [name, fn] of steps) {
    try {
      fn();
    } catch (err) {
      // Don't rethrow: a single failing step used to abort the whole
      // initializeSchema (and thus getDb's first-boot path), leaving later
      // migrations unrun and the DB in a half-migrated state. Log and continue,
      // matching ensurePhase1Schema's safeMigrate behaviour. getDb falls back
      // to ensurePhase1Schema regardless, which re-applies everything that can
      // be applied.
      console.error(`[db] Migration step "${name}" failed (continuing):`, err);
    }
  }
}

function migrateUsersSchema(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "updated_at")) {
    db.exec("ALTER TABLE users ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    db.prepare("UPDATE users SET updated_at = created_at WHERE IFNULL(TRIM(updated_at), '') = ''").run();
  }
}

function migrateInspectionsSchema(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(inspections)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "updated_at")) {
    // SQLite requires a constant default on ADD COLUMN; non-constant defaults fail the migration.
    db.exec("ALTER TABLE inspections ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    db.prepare("UPDATE inspections SET updated_at = created_at WHERE IFNULL(TRIM(updated_at), '') = ''").run();
  }
}

function migrateAssetClassCategories(db: Database.Database): void {
  const renames: Array<[string, string]> = [
    ["light-vehicle", "4wd"],
    ["heavy-vehicle", "cargo-truck"],
    ["equipment", "mobile-equipment"],
  ];
  for (const [from, to] of renames) {
    db.prepare("UPDATE vehicles SET asset_class = ? WHERE asset_class = ?").run(to, from);
  }
}

function migrateFieldIssueTicketing(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS issue_ticket_seq (
      organization_id TEXT NOT NULL,
      year INTEGER NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (organization_id, year)
    );
  `);

  const cols = db.prepare("PRAGMA table_info(field_issue_reports)").all() as Array<{ name: string }>;
  const has = (n: string) => cols.some((c) => c.name === n);

  const additions: Array<[string, string]> = [
    ["ticket_uid", "TEXT"],
    ["closed_at", "TEXT"],
    ["closed_by_id", "TEXT DEFAULT ''"],
    ["closed_by_name", "TEXT DEFAULT ''"],
    ["attended_by_name", "TEXT DEFAULT ''"],
    ["closeout_outcome", "TEXT DEFAULT ''"],
    ["closeout_notes", "TEXT DEFAULT ''"],
  ];

  for (const [name, def] of additions) {
    if (!has(name)) {
      db.exec(`ALTER TABLE field_issue_reports ADD COLUMN ${name} ${def}`);
    }
  }

  const needsUid = db
    .prepare(`SELECT id FROM field_issue_reports WHERE ticket_uid IS NULL OR TRIM(IFNULL(ticket_uid, '')) = ''`)
    .all() as Array<{ id: string }>;
  for (const r of needsUid) {
    const uid = `IR-MIG-${r.id.replace(/-/g, "").slice(0, 16)}`;
    db.prepare(`UPDATE field_issue_reports SET ticket_uid = ? WHERE id = ?`).run(uid, r.id);
  }

  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_field_reports_ticket_uid ON field_issue_reports(ticket_uid)`);
}

function migrateVehicleCheckOverrideApprovers(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicle_check_override_approvers (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      hr_user_id INTEGER,
      hr_employee_id TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (organization_id, email)
    );
    CREATE INDEX IF NOT EXISTS idx_vc_approvers_org ON vehicle_check_override_approvers(organization_id);
  `);
}

/** EHS-maintained register: employees from HR directory + license evidence + test pass dates. */
function migrateEhsApprovedDrivers(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ehs_approved_drivers (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      hr_user_id INTEGER,
      hr_employee_id TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      license_valid_from TEXT NOT NULL DEFAULT '',
      license_expiry TEXT NOT NULL DEFAULT '',
      license_originally_issued TEXT NOT NULL DEFAULT '',
      written_test_passed_at TEXT NOT NULL DEFAULT '',
      road_test_passed_at TEXT NOT NULL DEFAULT '',
      eye_test_passed_at TEXT NOT NULL DEFAULT '',
      reaction_test_passed_at TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by_id TEXT NOT NULL DEFAULT '',
      updated_by_name TEXT NOT NULL DEFAULT '',
      UNIQUE (organization_id, email)
    );
    CREATE INDEX IF NOT EXISTS idx_ehs_drivers_org ON ehs_approved_drivers(organization_id);
    CREATE INDEX IF NOT EXISTS idx_ehs_drivers_email ON ehs_approved_drivers(organization_id, email);
  `);
}

/**
 * D018 operator register: bring the five Pass / Fail / Pending assessments, the
 * per-record EHS attestation, and a per-category authorizations matrix into Fleet Hub.
 * Runs after migrateEhsApprovedDrivers so the base table exists.
 */
function migrateEhsOperatorRegister(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ehs_approved_drivers' LIMIT 1")
    .get();
  if (!exists) return;

  const cols = db.prepare("PRAGMA table_info(ehs_approved_drivers)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    ["vision_result", "TEXT NOT NULL DEFAULT 'pending'"],
    ["hearing_result", "TEXT NOT NULL DEFAULT 'pending'"],
    ["reaction_result", "TEXT NOT NULL DEFAULT 'pending'"],
    ["written_offroad_result", "TEXT NOT NULL DEFAULT 'pending'"],
    ["practical_result", "TEXT NOT NULL DEFAULT 'pending'"],
    ["attested_by_id", "TEXT NOT NULL DEFAULT ''"],
    ["attested_by_name", "TEXT NOT NULL DEFAULT ''"],
    ["attested_at", "TEXT DEFAULT NULL"],
    ["license_originally_issued", "TEXT NOT NULL DEFAULT ''"],
    ["fm_app_quiz_passed_at", "TEXT DEFAULT NULL"],
    ["fm_app_quiz_score", "REAL DEFAULT NULL"],
    ["fm_app_quiz_version", "TEXT NOT NULL DEFAULT ''"],
  ];
  const needBackfill = additions.some(([c]) => !has(c));
  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE ehs_approved_drivers ADD COLUMN ${col} ${def}`);
    }
  }

  // Do not count these columns toward the historical assessment backfill.
  for (const col of ["provisional_issued_at", "provisional_expires_at",
    "provisional_issued_by", "provisional_reason", "provisional_revoked_at", "provisional_completed_at", "provisional_licence_basis"]) {
    if (!has(col)) db.exec(`ALTER TABLE ehs_approved_drivers ADD COLUMN ${col} TEXT DEFAULT NULL`);
  }

  // One-shot back-fill of the new tri-state assessments from the legacy date columns.
  // Reaction remains reaction; hearing stays pending so EHS has to deliberately confirm
  // the new test (which was not in the old schema).
  if (needBackfill) {
    db.exec(`
      UPDATE ehs_approved_drivers
      SET vision_result = CASE WHEN TRIM(COALESCE(eye_test_passed_at, '')) != '' THEN 'pass' ELSE 'pending' END,
          reaction_result = CASE WHEN TRIM(COALESCE(reaction_test_passed_at, '')) != '' THEN 'pass' ELSE 'pending' END,
          written_offroad_result = CASE WHEN TRIM(COALESCE(written_test_passed_at, '')) != '' THEN 'pass' ELSE 'pending' END,
          practical_result = CASE WHEN TRIM(COALESCE(road_test_passed_at, '')) != '' THEN 'pass' ELSE 'pending' END,
          attested_at = NULL
      WHERE vision_result = 'pending'
    `);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ehs_operator_authorizations (
      id TEXT PRIMARY KEY,
      operator_id TEXT NOT NULL REFERENCES ehs_approved_drivers(id) ON DELETE CASCADE,
      category_code TEXT NOT NULL,
      grant TEXT NOT NULL DEFAULT 'none',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (operator_id, category_code)
    );
    CREATE INDEX IF NOT EXISTS idx_ehs_ops_auth_op ON ehs_operator_authorizations(operator_id);
    CREATE INDEX IF NOT EXISTS idx_ehs_ops_auth_cat ON ehs_operator_authorizations(category_code);
  `);

  // Back-fill: each legacy driver gets a fleet_vehicle_onroad authorization matching
  // their status so the new register keeps its existing "driver" semantics. We seed
  // once per operator; subsequent runs don't overwrite EHS-edited grants.
  db.exec(`
    INSERT OR IGNORE INTO ehs_operator_authorizations (id, operator_id, category_code, grant, notes, created_at, updated_at)
    SELECT
      lower(hex(randomblob(16))),
      d.id,
      'fleet_vehicle_onroad',
      CASE WHEN d.status = 'active' THEN 'approved' ELSE 'none' END,
      '',
      datetime('now'),
      datetime('now')
    FROM ehs_approved_drivers d
  `);
}

/**
 * Email-keyed FM app quiz pass ledger. Stamped when a user passes the quiz even
 * before they appear on ehs_approved_drivers; synced onto operator rows by email.
 */
function migrateFmAppQuizPasses(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fm_app_quiz_passes (
      email TEXT PRIMARY KEY,
      passed_at TEXT NOT NULL,
      score REAL NOT NULL,
      version TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_fm_quiz_passed_at ON fm_app_quiz_passes(passed_at);
  `);
}

/**
 * Transmission derate on driving authorizations + trip checkout snapshots.
 *
 * `ehs_operator_authorizations.transmission_scope`: 'any' (default) |
 * 'automatic_only' — the derated grant for drivers whose road test was done in
 * an automatic; valid only for vehicles with vehicles.transmission='automatic'.
 *
 * `trips.driver_transmission_scope` / `trips.vehicle_transmission`: snapshot at
 * checkout so the trip record proves which scope/vehicle pairing was gated.
 */
function migrateTransmissionScope(db: Database.Database): void {
  const authCols = db
    .prepare("PRAGMA table_info(ehs_operator_authorizations)")
    .all() as Array<{ name: string }>;
  if (!authCols.some((c) => c.name === "transmission_scope")) {
    db.exec(
      `ALTER TABLE ehs_operator_authorizations ADD COLUMN transmission_scope TEXT NOT NULL DEFAULT 'any'`
    );
  }

  const tripCols = db.prepare("PRAGMA table_info(trips)").all() as Array<{ name: string }>;
  const tripHas = (col: string) => tripCols.some((c) => c.name === col);
  if (!tripHas("driver_transmission_scope")) {
    db.exec(`ALTER TABLE trips ADD COLUMN driver_transmission_scope TEXT NOT NULL DEFAULT ''`);
  }
  if (!tripHas("vehicle_transmission")) {
    db.exec(`ALTER TABLE trips ADD COLUMN vehicle_transmission TEXT NOT NULL DEFAULT ''`);
  }
}

/**
 * Curated roster of fleet mechanics per organisation. Edited by admin / superadmin /
 * manager / fleet_lead or PR department DPO / HR / IT / Fleet; read by everyone.
 * Drives the Work Order Assign-to / Worker pickers (replacing the hardcoded list).
 */
/**
 * Work-order human numbers + structured failure capture (2026-09-17).
 *
 * `work_order_number`: human UID (WO-LS-2026-00042) allocated from
 * `work_order_seq` per org+year; backfilled for legacy rows in created order.
 * `symptom` / `diagnosis` / `intervention`: the structured failure record —
 * what was observed, the root cause found, the work performed. These feed
 * per-vehicle failure-mode analysis for retire-vs-keep decisions.
 */
function migrateWorkOrderFailureFields(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_order_seq (
      organization_id TEXT NOT NULL,
      year INTEGER NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (organization_id, year)
    );
  `);

  const cols = db.prepare("PRAGMA table_info(work_orders)").all() as Array<{ name: string }>;
  const has = (c: string) => cols.some((r) => r.name === c);
  const additions: Array<[string, string]> = [
    ["work_order_number", "TEXT NOT NULL DEFAULT ''"],
    ["symptom", "TEXT NOT NULL DEFAULT ''"],
    ["diagnosis", "TEXT NOT NULL DEFAULT ''"],
    ["intervention", "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE work_orders ADD COLUMN ${col} ${def}`);
    }
  }

  // Backfill human numbers for existing rows that lack one, oldest first,
  // sequenced within the WO's own created year so numbers stay chronological.
  const orgs = db
    .prepare("SELECT DISTINCT organization_id FROM work_orders WHERE work_order_number = ''")
    .all() as Array<{ organization_id: string }>;
  for (const { organization_id: orgId } of orgs) {
    const years = db
      .prepare(
        `SELECT DISTINCT substr(created_at, 1, 4) AS y FROM work_orders
         WHERE organization_id = ? AND work_order_number = '' ORDER BY y`
      )
      .all(orgId) as Array<{ y: string }>;
    for (const { y } of years) {
      const year = Number(y) || new Date().getFullYear();
      const seqRow = db
        .prepare("SELECT seq FROM work_order_seq WHERE organization_id = ? AND year = ?")
        .get(orgId, year) as { seq: number } | undefined;
      let seq = seqRow?.seq ?? 0;
      const rows = db
        .prepare(
          `SELECT id FROM work_orders
           WHERE organization_id = ? AND work_order_number = '' AND substr(created_at, 1, 4) = ?
           ORDER BY datetime(created_at), id`
        )
        .all(orgId, y) as Array<{ id: string }>;
      const orgCode = db
        .prepare("SELECT code FROM organizations WHERE id = ?")
        .get(orgId) as { code?: string } | undefined;
      const short = (orgCode?.code || "ORG")
        .replace(/^1PWR-/i, "")
        .replace(/[^A-Za-z0-9]/g, "")
        .slice(0, 4)
        .toUpperCase() || "ORG";
      const upd = db.prepare("UPDATE work_orders SET work_order_number = ? WHERE id = ?");
      for (const r of rows) {
        seq++;
        upd.run(`WO-${short}-${year}-${String(seq).padStart(5, "0")}`, r.id);
      }
      db.prepare(
        `INSERT INTO work_order_seq (organization_id, year, seq) VALUES (?, ?, ?)
         ON CONFLICT(organization_id, year) DO UPDATE SET seq = excluded.seq`
      ).run(orgId, year, seq);
    }
  }
}

/**
 * Curated roster of fleet mechanics per organisation. Edited by admin / superadmin /
 * manager / fleet_lead or PR department DPO / HR / IT / Fleet; read by everyone.
 * Drives the Work Order Assign-to / Worker pickers (replacing the hardcoded list).
 */
function migrateFleetMechanics(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_mechanics (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      hr_user_id INTEGER,
      hr_employee_id TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      mechanic_role TEXT NOT NULL DEFAULT 'mechanic',  -- mechanic | trainer | supervisor | apprentice
      specialties TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',            -- active | inactive
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by_id TEXT NOT NULL DEFAULT '',
      created_by_name TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by_id TEXT NOT NULL DEFAULT '',
      updated_by_name TEXT NOT NULL DEFAULT '',
      UNIQUE (organization_id, display_name)
    );
    CREATE INDEX IF NOT EXISTS idx_fleet_mechanics_org ON fleet_mechanics(organization_id);
    CREATE INDEX IF NOT EXISTS idx_fleet_mechanics_status ON fleet_mechanics(organization_id, status);
  `);

  // Seed the eight historical names once so Work Order Assign-to pickers keep functioning
  // on an existing DB. On a second run the UNIQUE constraint + INSERT OR IGNORE skips them.
  const seedNames = ["Tebesi", "Kola", "Thene", "Molefe", "Khanare", "Seutloali", "Kubutu", "Kelebone"];
  const insertSeed = db.prepare(
    `INSERT OR IGNORE INTO fleet_mechanics (id, organization_id, display_name, status, created_by_name, updated_by_name)
     VALUES (lower(hex(randomblob(16))), '1pwr_lesotho', ?, 'active', 'system-seed', 'system-seed')`
  );
  for (const n of seedNames) insertSeed.run(n);
}

/**
 * Workshop / awaiting-parts / grounded vehicle statuses now require an open work order
 * (submitted through in-progress, needs-parts, pr-submitted, or awaiting-parts); the
 * status_log keeps a `reason` column to capture overrides and write-off sign-offs. The
 * vehicle_status_signoffs table records who approved an exceptional status change (today
 * just `written-off`) so audits can trace management approval.
 */
function migrateVehicleStatusEnforcement(db: Database.Database): void {
  const cols = db
    .prepare(`PRAGMA table_info(status_log)`)
    .all() as Array<{ name: string }>;
  const hasReason = cols.some((c) => c.name === "reason");
  if (!hasReason) {
    db.exec(`ALTER TABLE status_log ADD COLUMN reason TEXT NOT NULL DEFAULT ''`);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicle_status_signoffs (
      id TEXT PRIMARY KEY,
      vehicle_id TEXT NOT NULL,
      organization_id TEXT NOT NULL DEFAULT '',
      old_status TEXT NOT NULL DEFAULT '',
      new_status TEXT NOT NULL,
      approver_id TEXT NOT NULL DEFAULT '',
      approver_name TEXT NOT NULL DEFAULT '',
      approver_role TEXT NOT NULL DEFAULT '',
      approver_department TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      signed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_vss_vehicle ON vehicle_status_signoffs(vehicle_id);
    CREATE INDEX IF NOT EXISTS idx_vss_signed_at ON vehicle_status_signoffs(signed_at DESC);
  `);
}

/**
 * Shared append-only audit log. Any entity_type/entity_id pair can write rows here; we use
 * it today for ehs_approved_drivers and fleet_mechanics. `before_json` / `after_json` are
 * free-form JSON so callers can record whichever columns matter.
 */
function migrateRecordMutationLog(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS record_mutation_log (
      id TEXT PRIMARY KEY,
      entity_type TEXT NOT NULL,          -- 'fleet_mechanic' | 'ehs_approved_driver' | ...
      entity_id TEXT NOT NULL,
      organization_id TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,               -- 'create' | 'update' | 'delete' | 'attest' | ...
      actor_id TEXT NOT NULL DEFAULT '',
      actor_name TEXT NOT NULL DEFAULT '',
      actor_role TEXT NOT NULL DEFAULT '',
      actor_department TEXT NOT NULL DEFAULT '',
      before_json TEXT NOT NULL DEFAULT '{}',
      after_json TEXT NOT NULL DEFAULT '{}',
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_record_mutation_log_entity ON record_mutation_log(entity_type, entity_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_record_mutation_log_org ON record_mutation_log(organization_id, created_at DESC);
  `);
}

/**
 * Per-country fleet-lead capability, separate from users.role so one person can be a
 * manager (mission approver) AND the fleet lead for exactly their own country.
 */
function migrateFleetLeadScopes(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_fleet_lead_scopes (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      organization_id TEXT NOT NULL,
      granted_by TEXT NOT NULL DEFAULT '',
      granted_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, organization_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_fleet_lead_scopes_org ON user_fleet_lead_scopes(organization_id);
  `);
}

function migrateOrganizationsRouteOrigin(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(organizations)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);
  if (!has("route_origin_lat")) {
    db.exec("ALTER TABLE organizations ADD COLUMN route_origin_lat REAL");
  }
  if (!has("route_origin_lng")) {
    db.exec("ALTER TABLE organizations ADD COLUMN route_origin_lng REAL");
  }
  db.prepare(
    `UPDATE organizations SET route_origin_lat = -29.315, route_origin_lng = 27.487
     WHERE route_origin_lat IS NULL AND id = '1pwr_lesotho'`
  ).run();
  // Zambia: Lusaka HQ ("LUN HQ", canonical site LSK), pin supplied by Matt Orosz
  // 2026-10-09. Only fills an unset origin, so an admin-edited value wins.
  db.prepare(
    `UPDATE organizations SET route_origin_lat = -15.4152423, route_origin_lng = 28.3511183
     WHERE route_origin_lat IS NULL AND route_origin_lng IS NULL AND id = '1pwr_zambia'`
  ).run();
}

/** Org fuel budget defaults (Excel safety factor + optional default pump price). */
function migrateOrganizationsFuelDefaults(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(organizations)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);
  if (!has("fuel_safety_factor")) {
    db.exec("ALTER TABLE organizations ADD COLUMN fuel_safety_factor REAL NOT NULL DEFAULT 2");
  }
  if (!has("fuel_default_pump_price")) {
    db.exec("ALTER TABLE organizations ADD COLUMN fuel_default_pump_price REAL");
  }
  // Lesotho / Benin: factor 2; currency already on the org row (LSL / XOF).
  db.prepare(
    `UPDATE organizations SET fuel_safety_factor = 2
     WHERE id IN ('1pwr_lesotho', '1pwr_benin') AND (fuel_safety_factor IS NULL OR fuel_safety_factor <= 0)`
  ).run();
  db.prepare(
    `UPDATE organizations SET currency = 'XOF' WHERE id = '1pwr_benin' AND trim(COALESCE(currency,'')) = ''`
  ).run();
  db.prepare(
    `UPDATE organizations SET currency = 'LSL' WHERE id = '1pwr_lesotho' AND trim(COALESCE(currency,'')) = ''`
  ).run();
}

/** Mission fuel budget snapshot + optional stop coordinates for map pins. */
function migrateMissionFuelBudget(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='missions' LIMIT 1")
    .get();
  if (!exists) return;

  const cols = db.prepare("PRAGMA table_info(missions)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);
  const additions: Array<[string, string]> = [
    ["fuel_road_km", "REAL"],
    ["fuel_estimated_km", "REAL"],
    ["fuel_total_km", "REAL"],
    ["fuel_economy_km_per_l", "REAL"],
    ["fuel_economy_l_per_100km", "REAL"],
    ["fuel_pump_price", "REAL"],
    ["fuel_currency", "TEXT NOT NULL DEFAULT ''"],
    ["fuel_safety_factor", "REAL"],
    ["fuel_liters", "REAL"],
    ["fuel_cost", "REAL"],
    ["fuel_budget", "REAL"],
    ["fuel_legs_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["fuel_disposition", "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE missions ADD COLUMN ${col} ${def}`);
    }
  }

  const stopExists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mission_stops' LIMIT 1")
    .get();
  if (stopExists) {
    const stopCols = db.prepare("PRAGMA table_info(mission_stops)").all() as Array<{ name: string }>;
    const stopHas = (col: string) => stopCols.some((c) => c.name === col);
    if (!stopHas("lat")) {
      db.exec("ALTER TABLE mission_stops ADD COLUMN lat REAL");
    }
    if (!stopHas("lng")) {
      db.exec("ALTER TABLE mission_stops ADD COLUMN lng REAL");
    }
  }

  const autoPrCols: Array<[string, string]> = [
    ["fuel_calculator_derived", "INTEGER NOT NULL DEFAULT 0"],
    ["fuel_budget_at_approval", "REAL"],
    ["fuel_route_signature_at_approval", "TEXT NOT NULL DEFAULT ''"],
    ["reapproval_required", "INTEGER NOT NULL DEFAULT 0"],
    ["fuel_reapproval_reason", "TEXT NOT NULL DEFAULT ''"],
    ["fuel_pr_id", "TEXT NOT NULL DEFAULT ''"],
    ["fuel_pr_number", "TEXT NOT NULL DEFAULT ''"],
    ["fuel_pr_status", "TEXT NOT NULL DEFAULT ''"],
    ["fuel_pr_error", "TEXT NOT NULL DEFAULT ''"],
    ["fuel_pr_created_at", "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of autoPrCols) {
    if (!has(col)) {
      db.exec(`ALTER TABLE missions ADD COLUMN ${col} ${def}`);
    }
  }
  // Missions drafted by another system (Nexus works plan): where from, and its stable ref
  // so a retry returns the same mission instead of creating a second one.
  const sourceCols: Array<[string, string]> = [
    ["source_system", "TEXT NOT NULL DEFAULT ''"],
    ["source_ref", "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of sourceCols) {
    if (!has(col)) {
      db.exec(`ALTER TABLE missions ADD COLUMN ${col} ${def}`);
    }
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_missions_source_ref ON missions(source_system, source_ref) WHERE source_ref <> ''",
  );
  db.prepare(
    `UPDATE missions SET fuel_calculator_derived = 1
     WHERE fuel_calculator_derived = 0
       AND fuel_budget > 0
       AND fuel_total_km > 0
       AND trim(COALESCE(fuel_legs_json, '')) NOT IN ('', '[]')`
  ).run();
  backfillApprovedMissionRouteBaselines(db);

  // Read-only cache of PR-app purchaseRequests stamped with fleetMissionId.
  db.exec(`
    CREATE TABLE IF NOT EXISTS mission_pr_links (
      pr_id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      organization_id TEXT NOT NULL DEFAULT '',
      pr_number TEXT NOT NULL DEFAULT '',
      pr_status TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'fuel',
      amount REAL,
      currency TEXT NOT NULL DEFAULT '',
      requestor_name TEXT NOT NULL DEFAULT '',
      pr_created_at TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_mission_pr_links_mission ON mission_pr_links(mission_id);
  `);
}

function migrateVehicleGpsSnapshots(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicle_gps_snapshots (
      id TEXT PRIMARY KEY,
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      organization_id TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      source_ts INTEGER NOT NULL,
      speed INTEGER NOT NULL DEFAULT 0,
      mileage INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (vehicle_id, source_ts)
    );
    CREATE INDEX IF NOT EXISTS idx_vehicle_gps_org_ts ON vehicle_gps_snapshots(organization_id, source_ts);
    CREATE INDEX IF NOT EXISTS idx_vehicle_gps_vehicle_ts ON vehicle_gps_snapshots(vehicle_id, source_ts);
  `);
}

function migrateVehiclesPhase1(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(vehicles)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    // Financial / TCO
    ["purchase_price", "REAL DEFAULT 0"],
    ["purchase_date", "TEXT DEFAULT ''"],
    ["purchase_currency", "TEXT DEFAULT 'LSL'"],
    ["residual_value", "REAL DEFAULT 0"],
    ["insurance_monthly", "REAL DEFAULT 0"],
    // Classification
    ["fuel_type", "TEXT DEFAULT ''"],
    ["transmission", "TEXT DEFAULT ''"],
    ["drivetrain", "TEXT DEFAULT ''"],
    ["engine_capacity_cc", "INTEGER DEFAULT 0"],
    ["seating_capacity", "INTEGER DEFAULT 0"],
    ["payload_capacity_kg", "REAL DEFAULT 0"],
    // Lifecycle
    ["total_mileage_km", "INTEGER DEFAULT 0"],
    ["expected_service_life_km", "INTEGER DEFAULT 0"],
    ["expected_service_life_years", "INTEGER DEFAULT 0"],
    ["eol_score", "REAL DEFAULT 0"],
    ["eol_status", "TEXT DEFAULT 'active'"],
    // Maintenance intervals
    ["service_interval_km", "INTEGER DEFAULT 10000"],
    ["service_interval_months", "INTEGER DEFAULT 6"],
    ["last_service_date", "TEXT DEFAULT ''"],
    ["last_service_km", "INTEGER DEFAULT 0"],
    ["next_service_due_date", "TEXT DEFAULT ''"],
    ["next_service_due_km", "INTEGER DEFAULT 0"],
    // Pool / assignment
    ["pool", "TEXT DEFAULT 'general'"],
    ["assigned_team", "TEXT DEFAULT ''"],
    // Audit (server-filled when Firebase user present)
    ["created_by_id", "TEXT NOT NULL DEFAULT ''"],
    ["created_by_name", "TEXT NOT NULL DEFAULT ''"],
    ["updated_by_id", "TEXT NOT NULL DEFAULT ''"],
    ["updated_by_name", "TEXT NOT NULL DEFAULT ''"],
    ["fuel_consumption_l_per_100km", "REAL"],
    ["fuel_consumption_source", "TEXT NOT NULL DEFAULT ''"],
    /** Road registration disc (window sticker); YYYY-MM-DD or empty = not tracked. */
    ["registration_disc_expiry_date", "TEXT DEFAULT NULL"],
    /** Lesotho road-transport B permit (see src/lib/vehicle-permit.ts). Number as printed. */
    ["b_permit_number", "TEXT NOT NULL DEFAULT ''"],
    /** B permit "Valid Until" day, YYYY-MM-DD; empty = not on file. */
    ["b_permit_expiry_date", "TEXT DEFAULT NULL"],
    /** Legacy PR Firestore referenceData_vehicles doc id before FM UUID became canonical. */
    ["pr_firestore_id", "TEXT DEFAULT ''"],
  ];

  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE vehicles ADD COLUMN ${col} ${def}`);
    }
  }
}

/**
 * Secondment: the owner stays in organization_id; the borrowing org and window live here.
 * NULL seconded_to_org = not seconded. See src/lib/vehicle-secondment.ts.
 */
function migrateVehicleSecondment(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(vehicles)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);
  for (const col of [
    "seconded_to_org",
    "secondment_start",
    "secondment_expected_return",
    "secondment_request_id",
  ]) {
    if (!has(col)) {
      db.exec(`ALTER TABLE vehicles ADD COLUMN ${col} TEXT DEFAULT NULL`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vehicles_seconded_to_org ON vehicles(seconded_to_org)`);
}

/**
 * Legacy SQLite DBs may have an older `driver_vehicle_checks` shape (CREATE TABLE IF NOT EXISTS
 * never adds new columns). Align with current API / createPhase1Tables by adding any missing columns.
 */
function migrateDriverVehicleChecksSchema(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='driver_vehicle_checks' LIMIT 1")
    .get();
  if (!exists) return;

  const colNames = new Set(
    (db.prepare("PRAGMA table_info(driver_vehicle_checks)").all() as Array<{ name: string }>).map((c) => c.name)
  );

  const additions: Array<[string, string]> = [
    ["organization_id", "TEXT NOT NULL DEFAULT '1pwr_lesotho'"],
    ["trip_id", "TEXT DEFAULT NULL"],
    ["mission_id", "TEXT DEFAULT NULL"],
    ["driver_id", "TEXT NOT NULL DEFAULT ''"],
    ["driver_hr_employee_id", "TEXT NOT NULL DEFAULT ''"],
    ["driver_name", "TEXT NOT NULL DEFAULT ''"],
    ["mileage_km", "INTEGER"],
    ["check_date", "TEXT NOT NULL DEFAULT ''"],
    ["route_from", "TEXT NOT NULL DEFAULT ''"],
    ["route_to", "TEXT NOT NULL DEFAULT ''"],
    ["direction", "TEXT NOT NULL DEFAULT 'departing'"],
    ["electrics_front_lights", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_rear_lights", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_indicators", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_brake_lights", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_horn", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_windows", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_central_locking", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_wipers", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_dashboard_gauges", "TEXT NOT NULL DEFAULT 'pass'"],
    ["electrics_ac_heating", "TEXT NOT NULL DEFAULT 'pass'"],
    ["fluids_engine_oil", "TEXT NOT NULL DEFAULT 'pass'"],
    ["fluids_engine_coolant", "TEXT NOT NULL DEFAULT 'pass'"],
    ["fluids_power_steering", "TEXT NOT NULL DEFAULT 'pass'"],
    ["fluids_transmission", "TEXT NOT NULL DEFAULT 'pass'"],
    ["fluids_fuel", "TEXT NOT NULL DEFAULT 'pass'"],
    ["drive_steering", "TEXT NOT NULL DEFAULT 'pass'"],
    ["drive_brakes", "TEXT NOT NULL DEFAULT 'pass'"],
    ["drive_tire_pressure", "TEXT NOT NULL DEFAULT 'pass'"],
    ["visual_spare_wheel_condition", "TEXT NOT NULL DEFAULT 'pass'"],
    ["visual_doors", "TEXT NOT NULL DEFAULT 'pass'"],
    ["failure_descriptions", "TEXT NOT NULL DEFAULT '{}'"],
    ["remarks", "TEXT NOT NULL DEFAULT ''"],
    ["travel_phone_number", "TEXT NOT NULL DEFAULT ''"],
    ["equip_jack", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_spare_wheel", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_triangle", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_jump_leads", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_fire_extinguisher", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_phone_charger", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_first_aid_kit", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_flashlight", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_tool_wheel_spanners", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_tool_multimeter", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_tool_cable_cutters", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_tool_pliers", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_tool_tow_straps", "INTEGER NOT NULL DEFAULT 1"],
    ["equip_tool_inverter", "INTEGER NOT NULL DEFAULT 1"],
    ["office_toolkit_status", "TEXT DEFAULT NULL"],
    ["has_exceptions", "INTEGER NOT NULL DEFAULT 0"],
    ["exception_items", "TEXT NOT NULL DEFAULT '[]'"],
    ["exception_approved", "INTEGER NOT NULL DEFAULT 0"],
    ["approved_by_id", "TEXT NOT NULL DEFAULT ''"],
    ["approved_by", "TEXT DEFAULT ''"],
    ["approved_at", "TEXT DEFAULT NULL"],
    ["approval_method", "TEXT DEFAULT ''"],
    ["overall_pass", "INTEGER NOT NULL DEFAULT 1"],
    ["created_at", "TEXT NOT NULL DEFAULT ''"],
    ["updated_at", "TEXT NOT NULL DEFAULT ''"],
    ["valid_for_departure_on", "TEXT DEFAULT NULL"],
    ["passenger_manifest", "TEXT NOT NULL DEFAULT '[]'"],
  ];

  for (const [col, def] of additions) {
    if (!colNames.has(col)) {
      db.exec(`ALTER TABLE driver_vehicle_checks ADD COLUMN ${col} ${def}`);
      colNames.add(col);
    }
  }

  db.exec("CREATE INDEX IF NOT EXISTS idx_dvc_vehicle ON driver_vehicle_checks(vehicle_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_dvc_trip ON driver_vehicle_checks(trip_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_dvc_mission ON driver_vehicle_checks(mission_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_dvc_date ON driver_vehicle_checks(check_date)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_dvc_driver_hr_employee ON driver_vehicle_checks(driver_hr_employee_id)");
}

/**
 * Legacy post_deployment_checks tables pre-date several columns (trip_id,
 * mechanic_*, check_items, findings, work_order_ids, overall_status). CREATE
 * TABLE IF NOT EXISTS in createPhase1Tables is a no-op on existing tables, so
 * those columns must be added here via guarded ALTER — otherwise the index on
 * trip_id (and any SELECT referencing these columns) throws "no such column"
 * and aborts the rest of the schema init. Mirrors migrateDriverVehicleChecksSchema.
 */
function migratePostDeploymentChecksSchema(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='post_deployment_checks' LIMIT 1")
    .get();
  if (!exists) return;

  const colNames = new Set(
    (db.prepare("PRAGMA table_info(post_deployment_checks)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  const has = (col: string) => colNames.has(col);

  const additions: Array<[string, string]> = [
    ["trip_id", "TEXT DEFAULT NULL"],
    ["mechanic_id", "TEXT NOT NULL DEFAULT ''"],
    ["mechanic_name", "TEXT NOT NULL DEFAULT ''"],
    ["check_items", "TEXT NOT NULL DEFAULT '[]'"],
    ["findings", "TEXT NOT NULL DEFAULT '[]'"],
    ["work_order_ids", "TEXT NOT NULL DEFAULT '[]'"],
    ["overall_status", "TEXT NOT NULL DEFAULT 'pass'"],
  ];
  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE post_deployment_checks ADD COLUMN ${col} ${def}`);
    }
  }

  // Index on trip_id only once the column is confirmed present.
  if (has("trip_id") || additions.some(([c]) => c === "trip_id")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_pdc_trip ON post_deployment_checks(trip_id)");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_pdc_vehicle ON post_deployment_checks(vehicle_id)");
}

function migrateVehicleCountryChangeWorkflow(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicle_country_change_requests (
      id TEXT PRIMARY KEY,
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      from_organization_id TEXT NOT NULL,
      to_organization_id TEXT NOT NULL,
      change_kind TEXT NOT NULL,
      reason TEXT NOT NULL,
      effective_date TEXT DEFAULT '',
      expected_return_date TEXT DEFAULT '',
      transfer_summary TEXT DEFAULT '',
      mission_trip_id TEXT DEFAULT '',
      mechanical_inspection_id TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending_fleet',
      requested_by_id TEXT NOT NULL DEFAULT '',
      requested_by_name TEXT NOT NULL DEFAULT '',
      reviewed_by_id TEXT DEFAULT '',
      reviewed_by_name TEXT DEFAULT '',
      reviewed_at TEXT DEFAULT '',
      executive_signed_by_id TEXT DEFAULT '',
      executive_signed_by_name TEXT DEFAULT '',
      executive_signed_at TEXT DEFAULT '',
      rejection_reason TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_vccr_vehicle ON vehicle_country_change_requests(vehicle_id);
    CREATE INDEX IF NOT EXISTS idx_vccr_status ON vehicle_country_change_requests(status);
    CREATE INDEX IF NOT EXISTS idx_vccr_from_org ON vehicle_country_change_requests(from_organization_id);
  `);
}

function migrateTripOdometerReadings(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trip_odometer_readings (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      odo_km INTEGER NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      recorded_at TEXT NOT NULL,
      recorded_by_id TEXT NOT NULL DEFAULT '',
      recorded_by_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_trip_odo_trip ON trip_odometer_readings(trip_id);
    CREATE INDEX IF NOT EXISTS idx_trip_odo_org_recorded ON trip_odometer_readings(organization_id, recorded_at);
  `);
}

function migrateTripsPhase1(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(trips)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    ["authorized_driver_verified", "INTEGER DEFAULT 0"],
    ["approved_drivers", "TEXT DEFAULT '[]'"],
    ["loadout_manifest", "TEXT DEFAULT '[]'"],
    ["expected_return_at", "TEXT DEFAULT NULL"],
    ["mission_priority", "TEXT DEFAULT 'normal'"],
    ["approval_status", "TEXT DEFAULT 'auto-approved'"],
    ["approved_by", "TEXT DEFAULT ''"],
    ["am_allocation_ids", "TEXT DEFAULT '[]'"],
    ["mission_profile", "TEXT NOT NULL DEFAULT 'local'"],
    ["trip_shape", "TEXT NOT NULL DEFAULT 'one_way'"],
    ["planned_departure_date", "TEXT DEFAULT NULL"],
    ["departed_at", "TEXT DEFAULT NULL"],
    ["departure_confirmed_by_id", "TEXT DEFAULT ''"],
    ["departure_confirmed_by_name", "TEXT DEFAULT ''"],
    ["departure_discrepancy", "TEXT DEFAULT NULL"],
  ];

  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE trips ADD COLUMN ${col} ${def}`);
    }
  }
}

function createPhase1Tables(db: Database.Database): void {
  // Run each statement independently. CREATE TABLE IF NOT EXISTS is a no-op on
  // existing tables, so the columns a CREATE INDEX references may legitimately
  // not exist yet on legacy DBs (they're added by the dedicated migrate*Schema
  // functions via ALTER). A single index throwing "no such column: X" here used
  // to abort the whole block — leaving later tables uncreated — so each
  // statement is try/caught and the failure is logged, not rethrown.
  const statements = `
    CREATE TABLE IF NOT EXISTS driver_vehicle_checks (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      trip_id TEXT DEFAULT NULL,
      mission_id TEXT DEFAULT NULL,
      driver_id TEXT NOT NULL DEFAULT '',
      -- Stable HR identity snapshot. driver_id points at Fleet's EHS operator
      -- record and is not an HR employee identifier.
      driver_hr_employee_id TEXT NOT NULL DEFAULT '',
      driver_name TEXT NOT NULL DEFAULT '',
      mileage_km INTEGER,
      check_date TEXT NOT NULL DEFAULT (date('now')),
      route_from TEXT NOT NULL DEFAULT '',
      route_to TEXT NOT NULL DEFAULT '',
      direction TEXT NOT NULL DEFAULT 'departing',

      -- Electrics (pass | fail)
      electrics_front_lights TEXT NOT NULL DEFAULT 'pass',
      electrics_rear_lights TEXT NOT NULL DEFAULT 'pass',
      electrics_indicators TEXT NOT NULL DEFAULT 'pass',
      electrics_brake_lights TEXT NOT NULL DEFAULT 'pass',
      electrics_horn TEXT NOT NULL DEFAULT 'pass',
      electrics_windows TEXT NOT NULL DEFAULT 'pass',
      electrics_central_locking TEXT NOT NULL DEFAULT 'pass',
      electrics_wipers TEXT NOT NULL DEFAULT 'pass',
      electrics_dashboard_gauges TEXT NOT NULL DEFAULT 'pass',
      electrics_ac_heating TEXT NOT NULL DEFAULT 'pass',

      -- Fluids
      fluids_engine_oil TEXT NOT NULL DEFAULT 'pass',
      fluids_engine_coolant TEXT NOT NULL DEFAULT 'pass',
      fluids_power_steering TEXT NOT NULL DEFAULT 'pass',
      fluids_transmission TEXT NOT NULL DEFAULT 'pass',
      fluids_fuel TEXT NOT NULL DEFAULT 'pass',

      -- Driveability
      drive_steering TEXT NOT NULL DEFAULT 'pass',
      drive_brakes TEXT NOT NULL DEFAULT 'pass',
      drive_tire_pressure TEXT NOT NULL DEFAULT 'pass',

      -- Visual
      visual_spare_wheel_condition TEXT NOT NULL DEFAULT 'pass',
      visual_doors TEXT NOT NULL DEFAULT 'pass',

      -- Failure descriptions (JSON keyed by field name)
      failure_descriptions TEXT NOT NULL DEFAULT '{}',

      -- Remarks
      remarks TEXT NOT NULL DEFAULT '',

      -- 1PWR handset — number on SIM / contact (paired with equip_phone_charger)
      travel_phone_number TEXT NOT NULL DEFAULT '',

      -- Equipment availability (1 = yes, 0 = no)
      equip_jack INTEGER NOT NULL DEFAULT 1,
      equip_spare_wheel INTEGER NOT NULL DEFAULT 1,
      equip_triangle INTEGER NOT NULL DEFAULT 1,
      equip_jump_leads INTEGER NOT NULL DEFAULT 1,
      equip_fire_extinguisher INTEGER NOT NULL DEFAULT 1,
      equip_phone_charger INTEGER NOT NULL DEFAULT 1,
      equip_first_aid_kit INTEGER NOT NULL DEFAULT 1,
      equip_flashlight INTEGER NOT NULL DEFAULT 1,
      equip_tool_wheel_spanners INTEGER NOT NULL DEFAULT 1,
      equip_tool_multimeter INTEGER NOT NULL DEFAULT 1,
      equip_tool_cable_cutters INTEGER NOT NULL DEFAULT 1,
      equip_tool_pliers INTEGER NOT NULL DEFAULT 1,
      equip_tool_tow_straps INTEGER NOT NULL DEFAULT 1,
      equip_tool_inverter INTEGER NOT NULL DEFAULT 1,
      office_toolkit_status TEXT DEFAULT NULL,

      -- Exception workflow
      has_exceptions INTEGER NOT NULL DEFAULT 0,
      exception_items TEXT NOT NULL DEFAULT '[]',
      exception_approved INTEGER NOT NULL DEFAULT 0,
      approved_by_id TEXT NOT NULL DEFAULT '',
      approved_by TEXT DEFAULT '',
      approved_at TEXT DEFAULT NULL,
      approval_method TEXT DEFAULT '',

      -- Overall
      overall_pass INTEGER NOT NULL DEFAULT 1,

      -- Optional: date this check is intended to cover (e.g. evening check for next-day departure).
      valid_for_departure_on TEXT DEFAULT NULL,

      -- Passenger manifest: JSON array of { employee_id, name, department, country }
      -- referencing HR directory records. Canonical reference is employee_id; the
      -- name snapshot is kept for display/audit history.
      passenger_manifest TEXT NOT NULL DEFAULT '[]',

      -- Timestamps
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_dvc_vehicle ON driver_vehicle_checks(vehicle_id);
    CREATE INDEX IF NOT EXISTS idx_dvc_trip ON driver_vehicle_checks(trip_id);
    CREATE INDEX IF NOT EXISTS idx_dvc_mission ON driver_vehicle_checks(mission_id);
    CREATE INDEX IF NOT EXISTS idx_dvc_date ON driver_vehicle_checks(check_date);
    CREATE INDEX IF NOT EXISTS idx_dvc_valid_for ON driver_vehicle_checks(valid_for_departure_on);
    CREATE INDEX IF NOT EXISTS idx_dvc_driver_hr_employee ON driver_vehicle_checks(driver_hr_employee_id);

    CREATE TABLE IF NOT EXISTS vehicle_requests (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      requested_by_id TEXT NOT NULL DEFAULT '',
      requested_by_name TEXT NOT NULL DEFAULT '',
      requested_for TEXT NOT NULL DEFAULT '',
      vehicle_id TEXT DEFAULT NULL,
      assigned_vehicle_id TEXT DEFAULT NULL,
      purpose TEXT NOT NULL DEFAULT '',
      destination TEXT NOT NULL DEFAULT '',
      departure_date TEXT NOT NULL DEFAULT '',
      return_date TEXT NOT NULL DEFAULT '',
      passengers TEXT DEFAULT '',
      required_vehicle_class TEXT DEFAULT '',
      loadout_description TEXT DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'requested',
      approved_by_id TEXT DEFAULT '',
      approved_by_name TEXT DEFAULT '',
      rejection_reason TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_vr_org ON vehicle_requests(organization_id);
    CREATE INDEX IF NOT EXISTS idx_vr_status ON vehicle_requests(status);

    CREATE TABLE IF NOT EXISTS scheduled_maintenance (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      maintenance_type TEXT NOT NULL DEFAULT 'full-service',
      description TEXT DEFAULT '',
      interval_km INTEGER DEFAULT 0,
      interval_months INTEGER DEFAULT 0,
      last_performed_date TEXT DEFAULT '',
      last_performed_km INTEGER DEFAULT 0,
      next_due_date TEXT DEFAULT '',
      next_due_km INTEGER DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'upcoming',
      work_order_id TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_sm_vehicle ON scheduled_maintenance(vehicle_id);
    CREATE INDEX IF NOT EXISTS idx_sm_status ON scheduled_maintenance(status);

    CREATE TABLE IF NOT EXISTS post_deployment_checks (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL DEFAULT '1pwr_lesotho',
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      trip_id TEXT DEFAULT NULL,
      mechanic_id TEXT NOT NULL DEFAULT '',
      mechanic_name TEXT NOT NULL DEFAULT '',
      check_items TEXT NOT NULL DEFAULT '[]',
      findings TEXT NOT NULL DEFAULT '[]',
      work_order_ids TEXT NOT NULL DEFAULT '[]',
      overall_status TEXT NOT NULL DEFAULT 'pass',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_pdc_vehicle ON post_deployment_checks(vehicle_id);
    -- idx_pdc_trip is created by migratePostDeploymentChecksSchema, which runs after
    -- this block and only creates the index once trip_id is confirmed present (it may
    -- be missing on legacy post_deployment_checks tables that pre-date the column —
    -- CREATE TABLE IF NOT EXISTS is a no-op on existing tables, so the column is added
    -- by ALTER there, and an unguarded index here would throw "no such column: trip_id".

    CREATE TABLE IF NOT EXISTS fleet_recovery_reviews (
      organization_id TEXT NOT NULL REFERENCES organizations(id),
      sitrep_reference TEXT NOT NULL,
      basis TEXT NOT NULL,
      adjustments TEXT NOT NULL,
      reviewed_at TEXT NOT NULL,
      PRIMARY KEY (organization_id, sitrep_reference)
    );
    CREATE INDEX IF NOT EXISTS idx_fleet_recovery_reviews_recent
      ON fleet_recovery_reviews(organization_id, reviewed_at DESC);

    CREATE TABLE IF NOT EXISTS pr_cost_cache (
      id TEXT PRIMARY KEY,
      work_order_id TEXT DEFAULT NULL,
      vehicle_id TEXT DEFAULT NULL,
      vehicle_code TEXT NOT NULL DEFAULT '',
      expense_type TEXT NOT NULL DEFAULT '',
      pr_number TEXT NOT NULL DEFAULT '',
      pr_status TEXT NOT NULL DEFAULT '',
      approved_amount REAL DEFAULT 0,
      currency TEXT DEFAULT 'LSL',
      description TEXT DEFAULT '',
      last_synced_at TEXT NOT NULL DEFAULT (datetime('now')),
      pr_created_at TEXT DEFAULT '',
      status_changed_at TEXT DEFAULT '',
      UNIQUE(pr_number)
    );

    -- idx_prc_vehicle / idx_prc_wo reference columns that legacy pr_cost_cache
    -- tables may lack (only id, pr_number). They are created by
    -- migratePrCostCacheSchema after the columns are confirmed present, so an
    -- unguarded index here can't throw "no such column: vehicle_code" and abort
    -- the rest of schema init.
  `;

  // Split into individual statements and run each in isolation. A failing
  // statement (e.g. an index on a column a legacy table lacks) is logged but
  // doesn't abort the rest of the block. Comment lines (--) are stripped
  // per-line BEFORE splitting on ';' so a comment followed by a real statement
  // doesn't merge with it and get filtered out.
  const stripped = statements
    .split("\n")
    .map((l) => l.trimStart())
    .filter((l) => !l.startsWith("--"))
    .join("\n");
  const stmts = stripped
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of stmts) {
    try {
      db.exec(stmt + ";");
    } catch (err) {
      console.error("[db] createPhase1Tables statement failed (continuing):", err);
    }
  }
}

/**
 * Legacy pr_cost_cache tables pre-date the work_order_id/vehicle_code/pr_status/
 * approved_amount/currency/description/last_synced_at columns (CREATE TABLE IF
 * NOT EXISTS is a no-op on existing tables, so they must be ALTERed in).
 * Also creates the vehicle_code/work_order_id indexes once those columns exist.
 */
function migratePrCostCacheSchema(db: Database.Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pr_cost_cache' LIMIT 1")
    .get();
  if (!exists) return;

  const colNames = new Set(
    (db.prepare("PRAGMA table_info(pr_cost_cache)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  const has = (col: string) => colNames.has(col);

  const additions: Array<[string, string]> = [
    ["work_order_id", "TEXT DEFAULT NULL"],
    ["vehicle_id", "TEXT DEFAULT NULL"],
    ["vehicle_code", "TEXT NOT NULL DEFAULT ''"],
    ["expense_type", "TEXT NOT NULL DEFAULT ''"],
    ["pr_status", "TEXT NOT NULL DEFAULT ''"],
    ["approved_amount", "REAL DEFAULT 0"],
    ["currency", "TEXT DEFAULT 'LSL'"],
    ["description", "TEXT DEFAULT ''"],
    ["last_synced_at", "TEXT NOT NULL DEFAULT (datetime('now'))"],
    ["pr_created_at", "TEXT DEFAULT ''"],
    ["status_changed_at", "TEXT DEFAULT ''"],
  ];
  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE pr_cost_cache ADD COLUMN ${col} ${def}`);
      colNames.add(col);
    }
  }

  if (colNames.has("vehicle_code")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_prc_vehicle ON pr_cost_cache(vehicle_code)");
  }
  if (colNames.has("vehicle_id")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_prc_vehicle_id ON pr_cost_cache(vehicle_id)");
  }
  if (colNames.has("work_order_id")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_prc_wo ON pr_cost_cache(work_order_id)");
  }
}

function migrateWorkOrdersPhase3(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(work_orders)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    ["third_party_quote_amount", "REAL DEFAULT 0"],
    ["third_party_invoice_number", "TEXT DEFAULT ''"],
    ["third_party_invoice_amount", "REAL DEFAULT 0"],
    ["third_party_delivery_date", "TEXT DEFAULT ''"],
    ["third_party_quality_notes", "TEXT DEFAULT ''"],
  ];

  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE work_orders ADD COLUMN ${col} ${def}`);
    }
  }
}

function migrateWorkOrderLaborPhase3(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(work_order_labor)").all() as Array<{ name: string }>;
  const has = (col: string) => cols.some((c) => c.name === col);

  const additions: Array<[string, string]> = [
    ["started_at", "TEXT DEFAULT NULL"],
    ["completed_at", "TEXT DEFAULT NULL"],
  ];

  for (const [col, def] of additions) {
    if (!has(col)) {
      db.exec(`ALTER TABLE work_order_labor ADD COLUMN ${col} ${def}`);
    }
  }
}

function seedDefaultData(db: Database.Database): void {
  // Seed organizations
  const orgCount = db.prepare("SELECT COUNT(*) as cnt FROM organizations").get() as { cnt: number };
  if (orgCount.cnt === 0) {
    db.exec(`
      INSERT INTO organizations (id, name, code, country, currency, timezone_offset) VALUES
        ('1pwr_lesotho', '1PWR Lesotho', '1PWR-LS', 'LS', 'LSL', 2),
        ('1pwr_zambia', '1PWR Zambia', '1PWR-ZM', 'ZM', 'ZMW', 2),
        ('1pwr_benin', '1PWR Benin', '1PWR-BN', 'BJ', 'XOF', 1);
    `);
  }

  // Seed reference data (dropdowns) if empty
  const refCount = db.prepare("SELECT COUNT(*) as cnt FROM reference_data").get() as { cnt: number };
  if (refCount.cnt === 0) {
    const insert = db.prepare(`
      INSERT OR IGNORE INTO reference_data (id, organization_id, type, code, label, sort_order)
      VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?)
    `);

    const seedRef = db.transaction((items: Array<{ org: string; type: string; code: string; label: string; sort: number }>) => {
      for (const i of items) {
        insert.run(i.org, i.type, i.code, i.label, i.sort);
      }
    });

    const lsOrg = "1pwr_lesotho";
    const zmOrg = "1pwr_zambia";
    const bnOrg = "1pwr_benin";

    seedRef([
      // Sites / Destinations — Lesotho
      { org: lsOrg, type: "site", code: "HQ", label: "HQ (Maseru)", sort: 1 },
      { org: lsOrg, type: "site", code: "MAK", label: "Makhunoane", sort: 2 },
      { org: lsOrg, type: "site", code: "MAS", label: "Masianokeng", sort: 3 },
      { org: lsOrg, type: "site", code: "SEB", label: "Semonkong/Sebapala", sort: 4 },
      { org: lsOrg, type: "site", code: "MAT", label: "Matsieng", sort: 5 },
      { org: lsOrg, type: "site", code: "LEB", label: "Lebelonyane", sort: 6 },
      { org: lsOrg, type: "site", code: "SEH", label: "Sehlabathebe", sort: 7 },
      { org: lsOrg, type: "site", code: "QN", label: "Qacha's Nek", sort: 8 },
      { org: lsOrg, type: "site", code: "TY", label: "Thaba-Tseka/Teyateyaneng", sort: 9 },
      { org: lsOrg, type: "site", code: "BFN", label: "Bloemfontein", sort: 10 },
      { org: lsOrg, type: "site", code: "JHB", label: "Johannesburg", sort: 11 },
      { org: lsOrg, type: "site", code: "OTHER", label: "Other", sort: 99 },

      // Sites — Zambia
      { org: zmOrg, type: "site", code: "LSK", label: "Lusaka HQ", sort: 1 },
      { org: zmOrg, type: "site", code: "KIT", label: "Kitwe", sort: 2 },
      { org: zmOrg, type: "site", code: "NDL", label: "Ndola", sort: 3 },

      // Sites — Benin
      { org: bnOrg, type: "site", code: "COT", label: "Cotonou HQ", sort: 1 },

      // Mission Types — all orgs
      ...["1pwr_lesotho", "1pwr_zambia", "1pwr_benin"].flatMap((org) => [
        { org, type: "mission_type", code: "fleet-mission", label: "Fleet Mission", sort: 1 },
        { org, type: "mission_type", code: "site-delivery", label: "Site Delivery", sort: 2 },
        { org, type: "mission_type", code: "procurement", label: "Procurement Run", sort: 3 },
        { org, type: "mission_type", code: "registration", label: "Vehicle Registration", sort: 4 },
        { org, type: "mission_type", code: "o&m-mission", label: "O&M Mission", sort: 5 },
        { org, type: "mission_type", code: "ehs-mission", label: "EHS Mission", sort: 6 },
        { org, type: "mission_type", code: "1meter-mission", label: "1Meter Mission", sort: 7 },
        { org, type: "mission_type", code: "other", label: "Other", sort: 99 },
      ]),

      // 3rd party shops — Lesotho
      { org: lsOrg, type: "third_party_shop", code: "BFN_SHOP", label: "BFN (Bloemfontein)", sort: 1 },
      { org: lsOrg, type: "third_party_shop", code: "DELTER", label: "Delter", sort: 2 },
      { org: lsOrg, type: "third_party_shop", code: "ECU_EXPRESS", label: "ECU Express", sort: 3 },
      { org: lsOrg, type: "third_party_shop", code: "JOHN_WILLIAMS", label: "John Williams", sort: 4 },
      { org: lsOrg, type: "third_party_shop", code: "MIDAS", label: "Midas", sort: 5 },
      { org: lsOrg, type: "third_party_shop", code: "AUTO_ELECTRICAL", label: "Auto Electrical", sort: 6 },
      { org: lsOrg, type: "third_party_shop", code: "DRIVELINE", label: "Driveline Shop", sort: 7 },
    ]);
  }
}
