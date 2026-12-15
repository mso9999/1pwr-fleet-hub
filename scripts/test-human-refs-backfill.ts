/** Test: human-ref backfill performance/equivalence (N1) and failed-migration retry policy (N2). Fixture DBs only. */
import Database from "better-sqlite3";
import assert from "node:assert/strict";
import {
  allocateMissionRef,
  allocateTripRef,
  backfillHumanRefs,
  ensureHumanRefSchema,
  resetHumanRefMigrationState,
  runHumanRefMigration,
} from "../src/lib/human-ref";

function fixture(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE organizations (id TEXT PRIMARY KEY, route_origin_lat REAL, route_origin_lng REAL);
    CREATE TABLE reference_data (id TEXT, organization_id TEXT, type TEXT, code TEXT, label TEXT, sort_order INTEGER, active INTEGER, meta TEXT);
    CREATE TABLE missions (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, created_at TEXT NOT NULL,
      departure_location TEXT DEFAULT '', destination TEXT DEFAULT '', notes TEXT DEFAULT '');
    CREATE TABLE mission_stops (id TEXT PRIMARY KEY, mission_id TEXT, stop_order INTEGER, location TEXT);
    CREATE TABLE trips (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, checkout_at TEXT NOT NULL,
      departure_location TEXT DEFAULT '', destination TEXT DEFAULT '', mission_id TEXT);
    INSERT INTO organizations VALUES ('1pwr_lesotho', NULL, NULL), ('1pwr_zambia', NULL, NULL), ('1pwr_benin', NULL, NULL);
    INSERT INTO reference_data VALUES
      ('1','1pwr_lesotho','site','HQ','Head Office',0,1,'{}'),
      ('2','1pwr_lesotho','site','TOS','Tosing',1,1,'{}'),
      ('3','1pwr_lesotho','site','MAK','Ha Makebe',2,1,'{}'),
      ('5','1pwr_zambia','site','LSK','LUN HQ (Lusaka)',0,1,'{}'),
      ('6','1pwr_zambia','site','PET','Petauke',1,1,'{}'),
      ('7','1pwr_benin','site','HQ','Siège social',0,1,'{}'),
      ('8','1pwr_benin','site','GBO','Gbowele',1,1,'{}');
  `);
  ensureHumanRefSchema(db);
  return db;
}

const ORGS = ["1pwr_lesotho", "1pwr_zambia", "1pwr_benin"];
const PLACES = ["Tosing", "Ha Makebe", "Petauke", "Gbowele", "Head Office", "Somewhere"];
const pad = (n: number, w = 5) => String(n).padStart(w, "0");

function seed(db: Database.Database, n: number): void {
  const im = db.prepare("INSERT INTO missions (id, organization_id, created_at, departure_location, destination) VALUES (?,?,?,?,?)");
  const it = db.prepare("INSERT INTO trips (id, organization_id, checkout_at, departure_location, destination, mission_id) VALUES (?,?,?,?,?,?)");
  const is = db.prepare("INSERT INTO mission_stops (id, mission_id, stop_order, location) VALUES (?,?,?,?)");
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const org = ORGS[i % 3];
      const day = 1 + (i % 28);
      const stamp = `2026-0${1 + (i % 9)}-${pad(day, 2)} ${pad(8 + (i % 10), 2)}:${pad(i % 60, 2)}:00`;
      // ids are not in creation order, to exercise the sort
      const mid = `m-${pad((i * 7919) % 100003, 6)}`;
      im.run(mid, org, stamp, "Head Office", PLACES[i % PLACES.length]);
      is.run(`s-${i}`, mid, 1, PLACES[(i + 1) % PLACES.length]);
      it.run(`t-${pad((i * 104729) % 100019, 6)}`, org, stamp, "Head Office", PLACES[(i + 2) % PLACES.length], i % 2 ? mid : null);
    }
  })();
  // a few pre-existing refs so sequences continue after an existing max
  db.prepare("UPDATE missions SET ref = '260101-M0042-KEEP-LS' WHERE id = (SELECT id FROM missions WHERE organization_id = '1pwr_lesotho' ORDER BY id LIMIT 1)").run();
  db.prepare("UPDATE trips SET ref = '260101-T0210-KEEP-ZM' WHERE id = (SELECT id FROM trips WHERE organization_id = '1pwr_zambia' ORDER BY id LIMIT 1)").run();
}

const snapshot = (db: Database.Database) =>
  JSON.stringify([
    db.prepare("SELECT id, ref FROM missions ORDER BY id").all(),
    db.prepare("SELECT id, ref FROM trips ORDER BY id").all(),
    db.prepare("SELECT kind, cc, last_seq FROM human_ref_counters ORDER BY kind, cc").all(),
  ]);

type MRow = { id: string; organization_id: string; created_at: string; departure_location: string; destination: string };
type TRow = { id: string; organization_id: string; checkout_at: string; departure_location: string; destination: string; mission_id: string | null };

/** The pre-optimisation algorithm: one allocation per row, each rescanning the table for the max. */
function naiveBackfill(db: Database.Database): void {
  const key = (t: string) => new Date(`${t.replace(" ", "T")}Z`).getTime();
  const by = <T extends { id: string }>(rows: T[], c: (r: T) => string) =>
    [...rows].sort((a, b) => key(c(a)) - key(c(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  db.transaction(() => {
    const ms = db.prepare("SELECT id, organization_id, created_at, departure_location, destination FROM missions WHERE ref IS NULL").all() as MRow[];
    for (const r of by(ms, (x) => x.created_at)) {
      const stops = (db.prepare("SELECT location FROM mission_stops WHERE mission_id = ? ORDER BY stop_order").all(r.id) as Array<{ location: string }>).map((s) => s.location);
      const ref = allocateMissionRef(db, { organizationId: r.organization_id, createdAt: r.created_at, departureLocation: r.departure_location, destination: r.destination, stops });
      db.prepare("UPDATE missions SET ref = ? WHERE id = ?").run(ref, r.id);
    }
    const ts = db.prepare("SELECT id, organization_id, checkout_at, departure_location, destination, mission_id FROM trips WHERE ref IS NULL").all() as TRow[];
    for (const r of by(ts, (x) => x.checkout_at)) {
      const ref = allocateTripRef(db, { organizationId: r.organization_id, createdAt: r.checkout_at, departureLocation: r.departure_location, destination: r.destination, missionId: r.mission_id });
      db.prepare("UPDATE trips SET ref = ? WHERE id = ?").run(ref, r.id);
    }
  }).immediate();
}

// ---- N1: identical to the naive algorithm (including high-water counters) on a smaller sample
{
  const a = fixture();
  const b = fixture();
  seed(a, 450);
  seed(b, 450);
  const res = backfillHumanRefs(a);
  naiveBackfill(b);
  assert.equal(res.missions, 449, "one mission already had a ref");
  assert.equal(res.trips, 449);
  assert.equal(snapshot(a), snapshot(b), "optimised backfill is byte-identical to the per-row algorithm");
  const lsMax = (a.prepare("SELECT last_seq FROM human_ref_counters WHERE kind='M' AND cc='LS'").get() as { last_seq: number }).last_seq;
  assert.ok(lsMax > 42, "LS mission sequence continued after the pre-existing M0042");
  assert.deepEqual(backfillHumanRefs(a), { missions: 0, trips: 0 }, "second run is a no-op");
  assert.equal(snapshot(a), snapshot(b));
}

// ---- N1: ~3000 rows is fast, refs unique
{
  const db = fixture();
  seed(db, 3000);
  const t0 = performance.now();
  const res = backfillHumanRefs(db);
  const ms = performance.now() - t0;
  assert.equal(res.missions + res.trips, 5998);
  assert.ok(ms < 2000, `3000 missions + 3000 trips backfilled in ${ms.toFixed(0)}ms (limit 2000ms)`);
  const dup = db.prepare("SELECT COUNT(*) AS c FROM (SELECT ref FROM trips GROUP BY ref HAVING COUNT(*) > 1)").get() as { c: number };
  assert.equal(dup.c, 0);
  console.log(`  3000-row backfill: ${ms.toFixed(0)}ms`);
}

// ---- N2: a failed backfill rolls back, logs once, is not retried in-process, retries on next process start
{
  const db = fixture();
  seed(db, 20);
  const before = snapshot(db);
  db.exec("CREATE TRIGGER boom BEFORE UPDATE OF ref ON trips BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const errors: unknown[][] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    runHumanRefMigration(db);
    runHumanRefMigration(db);
    runHumanRefMigration(db);
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 1, "logged exactly once across three getDb()-style calls");
  assert.equal(snapshot(db), before, "failed backfill rolled back fully (no refs, no counters)");

  db.exec("DROP TRIGGER boom");
  runHumanRefMigration(db);
  assert.equal(snapshot(db), before, "no retry in the same process even though the cause is gone");

  resetHumanRefMigrationState(); // = next process start
  runHumanRefMigration(db);
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM trips WHERE ref IS NULL").get() as { c: number }).c, 0, "retried on next start");
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM missions WHERE ref IS NULL").get() as { c: number }).c, 0);
}

console.log("human-ref backfill tests passed");
