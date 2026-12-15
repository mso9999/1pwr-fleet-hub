/** Test: human-readable references for trips and missions (build/parse, sequences, DEST, backfill, lookup). Fixture DBs only. */
import Database from "better-sqlite3";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  allocateMissionRef,
  allocateTripRef,
  backfillHumanRefs,
  buildRef,
  ensureHumanRefSchema,
  parseRef,
  pickDest,
  refCountry,
  refDateStamp,
  refSearchClause,
  resolveIdParam,
  resolveRefToId,
  sanitizeDest,
} from "../src/lib/human-ref";

function fixture(file = ":memory:"): Database.Database {
  const db = new Database(file);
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
      ('4','1pwr_lesotho','site','RET','Retreat',3,1,'{}'),
      ('5','1pwr_zambia','site','LSK','LUN HQ (Lusaka)',0,1,'{}'),
      ('6','1pwr_zambia','site','PET','Petauke',1,1,'{}'),
      ('7','1pwr_benin','site','HQ','Siège social',0,1,'{}'),
      ('8','1pwr_benin','site','GBO','Gbowele',1,1,'{}');
  `);
  ensureHumanRefSchema(db);
  return db;
}

// ---- build / parse round trip, formats, timezone dates
{
  const ref = buildRef({ date: "260918", kind: "T", seq: 12, dest: "tos", cc: "LS" });
  assert.equal(ref, "260918-T012-TOS-LS");
  assert.deepEqual(parseRef(ref), { date: "260918", kind: "T", seq: 12, dest: "TOS", cc: "LS" });
  assert.equal(buildRef({ date: "260918", kind: "M", seq: 1234, dest: "MULTI", cc: "ZM" }), "260918-M1234-MULTI-ZM");
  assert.equal(parseRef("260918-M1234-MULTI-ZM")?.seq, 1234);
  assert.equal(parseRef("260918-t012-tos-ls")?.dest, "TOS", "parse is case-insensitive");
  for (const bad of ["", "6dc11bca", "260918-X012-TOS-LS", "260918-T12-TOS-LS", "260918-T012-TOSING-LS", "260918-T012-TOS-US"]) {
    assert.equal(parseRef(bad), null, bad);
  }
  assert.equal(sanitizeDest("Ha-Makebe 2"), "HAMAK");
  assert.equal(refCountry("1pwr_lesotho"), "LS");
  assert.equal(refCountry("1pwr_zambia"), "ZM");
  assert.equal(refCountry("1pwr_benin"), "BJ");
  assert.equal(refCountry("BN"), "BJ");
  // 22:30 UTC on 17 Sep is already 18 Sep in Maseru/Lusaka (UTC+2) and Porto-Novo (UTC+1)
  assert.equal(refDateStamp("2026-09-17T22:30:00Z", "LS"), "260918");
  assert.equal(refDateStamp("2026-09-17T22:30:00Z", "ZM"), "260918");
  assert.equal(refDateStamp("2026-09-17T22:30:00Z", "BJ"), "260917");
  assert.equal(refDateStamp("2026-09-17 23:30:00", "BJ"), "260918", "SQLite datetime() strings are UTC");
}

// ---- DEST selection
{
  const sites = [
    { code: "HQ", label: "Head Office" },
    { code: "TOS", label: "Tosing" },
    { code: "MAK", label: "Ha Makebe" },
    { code: "RET", label: "Retreat" },
  ];
  const base = { sites, hqCode: "HQ", departureLocation: "RET" };
  assert.equal(pickDest({ ...base, destination: "TOS" }), "TOS", "single destination");
  assert.equal(pickDest({ ...base, destination: "Tosing" }), "TOS", "label resolves to code");
  assert.equal(pickDest({ ...base, destination: "TOS", stops: ["TOS", "RET"] }), "TOS", "return to origin ignored");
  assert.equal(pickDest({ ...base, destination: "HQ" }), "HQ", "stays at HQ");
  assert.equal(pickDest({ ...base, destination: "" }), "HQ", "unclear -> HQ");
  assert.equal(pickDest({ ...base, destination: "TOS", stops: ["TOS", "HQ"] }), "TOS", "return leg to HQ ignored");
  assert.equal(pickDest({ ...base, destination: "MAK", stops: ["TOS", "MAK"] }), "MAK", "final stop is the declared primary");
  assert.equal(pickDest({ ...base, destination: "TOS", stops: ["TOS", "MAK"] }), "MULTI", "several, no clear primary");
  assert.equal(pickDest({ sites, hqCode: "LSK", departureLocation: "LSK", destination: "LSK" }), "HQ");
  assert.equal(pickDest({ ...base, destination: "Unknown Village 7" }), "UNKNO", "unknown text: alnum, max 5");
}

// ---- per-country, per-kind sequences; allocation through the real destination logic
{
  const db = fixture();
  const m1 = allocateMissionRef(db, { organizationId: "1pwr_lesotho", createdAt: "2026-09-18T08:00:00Z", departureLocation: "HQ", destination: "TOS" });
  const m2 = allocateMissionRef(db, { organizationId: "1pwr_lesotho", createdAt: "2026-09-18T09:00:00Z", departureLocation: "HQ", destination: "HQ" });
  const mz = allocateMissionRef(db, { organizationId: "1pwr_zambia", createdAt: "2026-09-18T09:00:00Z", departureLocation: "LSK", destination: "PET" });
  const mb = allocateMissionRef(db, { organizationId: "1pwr_benin", createdAt: "2026-09-18T09:00:00Z", departureLocation: "HQ", destination: "GBO" });
  const t1 = allocateTripRef(db, { organizationId: "1pwr_lesotho", createdAt: "2026-09-18T09:00:00Z", departureLocation: "RET", destination: "TOS" });
  assert.equal(m1, "260918-M001-TOS-LS");
  assert.equal(m2, "260918-M002-HQ-LS");
  assert.equal(mz, "260918-M001-PET-ZM", "sequence is per country");
  assert.equal(mb, "260918-M001-GBO-BJ");
  assert.equal(t1, "260918-T001-TOS-LS", "sequence is per kind");
}

// ---- uniqueness under concurrent creation inside a transaction (two connections, one file)
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "human-refs-"));
  const file = path.join(dir, "t.db");
  try {
    const a = fixture(file);
    a.pragma("journal_mode = WAL");
    const b = new Database(file, { timeout: 0 });
    b.pragma("journal_mode = WAL");
    const seen = new Set<string>();
    const insert = (db: Database.Database, id: string, ref: string) => db.prepare("INSERT INTO trips (id, organization_id, checkout_at, ref) VALUES (?, '1pwr_lesotho', '2026-09-18T08:00:00Z', ?)").run(id, ref);

    // 100 allocations inside one transaction are unique and gap-free
    a.transaction(() => {
      for (let i = 0; i < 100; i += 1) {
        const ref = allocateTripRef(a, { organizationId: "1pwr_lesotho", createdAt: "2026-09-18T08:00:00Z", destination: "TOS" });
        assert.ok(!seen.has(ref));
        seen.add(ref);
        insert(a, `a${i}`, ref);
      }
    })();
    assert.equal(seen.size, 100);
    assert.ok(seen.has("260918-T100-TOS-LS"));

    // While A holds the write lock, B cannot allocate; after A commits B continues the sequence.
    a.exec("BEGIN IMMEDIATE");
    const refA = allocateTripRef(a, { organizationId: "1pwr_lesotho", createdAt: "2026-09-18T08:00:00Z", destination: "TOS" });
    insert(a, "a-last", refA);
    assert.throws(() => allocateTripRef(b, { organizationId: "1pwr_lesotho", createdAt: "2026-09-18T08:00:00Z", destination: "TOS" }), /SQLITE_BUSY|locked/i);
    a.exec("COMMIT");
    const refB = allocateTripRef(b, { organizationId: "1pwr_lesotho", createdAt: "2026-09-18T08:00:00Z", destination: "TOS" });
    assert.equal(refA, "260918-T101-TOS-LS");
    assert.equal(refB, "260918-T102-TOS-LS");

    // UNIQUE index backs it up
    assert.throws(() => insert(b, "dup", refA), /UNIQUE/);

    // deleting the newest row never lets its number be reused
    a.prepare("DELETE FROM trips WHERE ref = ?").run(refA);
    assert.equal(allocateTripRef(a, { organizationId: "1pwr_lesotho", createdAt: "2026-09-18T08:00:00Z", destination: "TOS" }), "260918-T103-TOS-LS");
    a.close();
    b.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---- backfill on a fixture DB with ~20 mixed rows
function seedLegacy(db: Database.Database): void {
  const mission = db.prepare("INSERT INTO missions (id, organization_id, created_at, departure_location, destination, notes) VALUES (?, ?, ?, ?, ?, ?)");
  const stop = db.prepare("INSERT INTO mission_stops (id, mission_id, stop_order, location) VALUES (?, ?, ?, ?)");
  const trip = db.prepare("INSERT INTO trips (id, organization_id, checkout_at, departure_location, destination, mission_id) VALUES (?, ?, ?, ?, ?, ?)");
  // inserted deliberately out of creation order; two share a timestamp (tie broken by id)
  mission.run("m-c", "1pwr_lesotho", "2026-09-20T10:00:00.000Z", "HQ", "MAK", "");
  mission.run("m-a", "1pwr_lesotho", "2026-09-18T08:00:00.000Z", "HQ", "TOS", "");
  mission.run("m-b", "1pwr_lesotho", "2026-09-18T08:00:00.000Z", "HQ", "HQ", "");
  mission.run("m-d", "1pwr_lesotho", "2026-09-21T10:00:00.000Z", "HQ", "MAK", "");
  mission.run("m-z", "1pwr_zambia", "2026-09-19T07:00:00.000Z", "LSK", "PET", "");
  mission.run("m-bj", "1pwr_benin", "2026-09-19T07:00:00.000Z", "HQ", "GBO", "");
  mission.run("m-tut", "1pwr_lesotho", "2026-09-19T07:00:00.000Z", "HQ", "TOS", "[fleet-hub tutorial sandbox] demo");
  stop.run("s1", "m-d", 1, "TOS");
  stop.run("s2", "m-d", 2, "MAK");
  stop.run("s3", "m-d", 3, "HQ");
  trip.run("t-3", "1pwr_lesotho", "2026-09-22 10:00:00", "HQ", "TOS", null);
  trip.run("t-1", "1pwr_lesotho", "2026-09-18T09:00:00.000Z", "RET", "TOS", null);
  trip.run("t-2", "1pwr_lesotho", "2026-09-20T11:00:00.000Z", "HQ", "MAK", "m-c");
  trip.run("t-4", "1pwr_lesotho", "2026-09-23T11:00:00.000Z", "HQ", "", null);
  trip.run("t-5", "1pwr_zambia", "2026-09-23T11:00:00.000Z", "LSK", "PET", null);
  trip.run("t-6", "1pwr_benin", "2026-09-23T11:00:00.000Z", "HQ", "GBO", null);
  trip.run("t-7", "1pwr_lesotho", "2026-09-24T11:00:00.000Z", "HQ", "Somewhere Else", null);
  for (let i = 0; i < 6; i += 1) trip.run(`t-x${i}`, "1pwr_lesotho", `2026-10-0${i + 1}T08:00:00.000Z`, "HQ", "TOS", null);
}
const dump = (db: Database.Database) =>
  JSON.stringify([
    db.prepare("SELECT id, ref FROM missions ORDER BY id").all(),
    db.prepare("SELECT id, ref FROM trips ORDER BY id").all(),
  ]);

{
  const db = fixture();
  seedLegacy(db);
  db.prepare("UPDATE trips SET ref = '260101-T050-KEEP-LS' WHERE id = 't-x0'").run(); // pre-existing ref must be untouched
  const first = backfillHumanRefs(db);
  assert.deepEqual(first, { missions: 6, trips: 12 }, "tutorial sandbox mission skipped, existing ref skipped");
  const after = dump(db);
  const refOf = (t: string, id: string) => (db.prepare(`SELECT ref FROM ${t} WHERE id = ?`).get(id) as { ref: string | null }).ref;

  assert.equal(refOf("missions", "m-a"), "260918-M001-TOS-LS", "creation order, id tiebreak");
  assert.equal(refOf("missions", "m-b"), "260918-M002-HQ-LS");
  assert.equal(refOf("missions", "m-c"), "260920-M003-MAK-LS");
  assert.equal(refOf("missions", "m-d"), "260921-M004-MAK-LS", "stops TOS,MAK,HQ: HQ return leg ignored, declared MAK is the final stop");
  assert.equal(refOf("missions", "m-z"), "260919-M001-PET-ZM");
  assert.equal(refOf("missions", "m-bj"), "260919-M001-GBO-BJ");
  assert.equal(refOf("missions", "m-tut"), null);
  assert.equal(refOf("trips", "t-x0"), "260101-T050-KEEP-LS", "existing ref untouched");
  assert.equal(refOf("trips", "t-1"), "260918-T051-TOS-LS", "sequence continues after existing max");
  assert.equal(refOf("trips", "t-2"), "260920-T052-MAK-LS", "trip inherits its mission's DEST");
  assert.equal(refOf("trips", "t-3"), "260922-T053-TOS-LS", "SQLite UTC timestamp");
  assert.equal(refOf("trips", "t-4"), "260923-T054-HQ-LS");
  assert.equal(refOf("trips", "t-5"), "260923-T001-PET-ZM");
  assert.equal(refOf("trips", "t-6"), "260923-T001-GBO-BJ");
  assert.equal(refOf("trips", "t-7"), "260924-T055-SOMEW-LS");
  const all = (db.prepare("SELECT ref FROM trips WHERE ref IS NOT NULL").all() as Array<{ ref: string }>).map((r) => r.ref);
  assert.equal(new Set(all).size, all.length, "all refs unique");

  const second = backfillHumanRefs(db);
  assert.deepEqual(second, { missions: 0, trips: 0 }, "second run is a no-op");
  assert.equal(dump(db), after, "second run changes nothing");

  // deterministic: same legacy data, different physical insert order -> same refs
  const db2 = fixture();
  seedLegacy(db2);
  db2.prepare("UPDATE trips SET ref = '260101-T050-KEEP-LS' WHERE id = 't-x0'").run();
  backfillHumanRefs(db2);
  assert.equal(dump(db2), after, "restored copy gets identical refs");

  // ---- lookup by reference
  assert.equal(resolveRefToId(db, "M", "260918-M001-TOS-LS"), "m-a");
  assert.equal(resolveRefToId(db, "M", "260918-m001-tos-ls"), "m-a", "case-insensitive");
  assert.equal(resolveRefToId(db, "T", "260918-T051-TOS-LS"), "t-1");
  assert.equal(resolveRefToId(db, "T", "260918-M001-TOS-LS"), null, "wrong kind");
  assert.equal(resolveRefToId(db, "M", "260918-M999-TOS-LS"), null, "unknown ref");
  assert.equal(resolveRefToId(db, "M", "m-a"), "m-a", "plain ids pass through (old links keep working)");
  assert.equal(resolveIdParam(db, "M", "260918-M999-TOS-LS"), "260918-M999-TOS-LS", "unknown ref falls through to a 404");
  const q = refSearchClause({ ref: "ref", id: "id" }, "M003");
  assert.deepEqual(db.prepare(`SELECT id FROM missions WHERE ${q.sql}`).all(...q.params), [{ id: "m-c" }]);
  const q2 = refSearchClause({ ref: "ref", id: "id" }, "m-d");
  assert.deepEqual(db.prepare(`SELECT id FROM missions WHERE ${q2.sql}`).all(...q2.params), [{ id: "m-d" }], "partial id still matches");
}

console.log("human-ref tests passed");
