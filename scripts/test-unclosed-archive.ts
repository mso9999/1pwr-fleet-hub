/**
 * Auto-archive of never-closed-out trips and missions: policy boundaries, backlog clock, mail failure
 * safety, archive/restore, idempotency, dry-run, closed items, no deletes. Temp fixture DB only.
 * Run: npm run test:unclosed-archive
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  DEFAULT_UNCLOSED_CONFIG,
  decideUnclosed,
  describeUnclosed,
  earliestArchiveDay,
  loadUnclosedConfig,
  unclosedArchiveEnabled,
  unclosedWhatsappEnabled,
  unclosedLabelText,
  EMPTY_UNCLOSED_STATE,
  type UnclosedState,
} from "../src/lib/unclosed-archive";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-unclosed-"));
process.env.DB_PATH = path.join(tmpDir, "test.db");
delete process.env.FM_SMTP_HOST;
delete process.env.FM_SMTP_USER;
delete process.env.FM_SMTP_PASSWORD;
delete process.env.FM_UNCLOSED_ARCHIVE_ENABLED;
delete process.env.FM_UNCLOSED_WA_ENABLED;
delete process.env.WA_BRIDGE_URL;
delete process.env.WA_BRIDGE_SECRET;

const at = (iso: string): Date => new Date(iso);
const cfg = DEFAULT_UNCLOSED_CONFIG;
const END = at("2026-12-01T00:00:00Z");
const st = (p: Partial<UnclosedState>): UnclosedState => ({ ...EMPTY_UNCLOSED_STATE, ...p });

// ---------- 1. pure policy: exact boundaries (end + 3 / 10 / 21 days, one minute either side) ----------
function policy(): void {
  assert.deepEqual(DEFAULT_UNCLOSED_CONFIG, {
    remind1Days: 3, remind2Days: 10, archiveDays: 21, remindGapDays: 7, archiveGapDays: 11, maxPerRun: 50,
  });
  const none = EMPTY_UNCLOSED_STATE;
  assert.equal(decideUnclosed({ plannedEnd: END }, none, at("2026-12-03T23:59:00Z"), cfg), "none");
  assert.equal(decideUnclosed({ plannedEnd: END }, none, at("2026-12-04T00:00:00Z"), cfg), "remind1");
  assert.equal(decideUnclosed({ plannedEnd: END }, none, at("2026-12-04T00:01:00Z"), cfg), "remind1");

  // 1st delivered 2026-12-04: end+10 and gap+7 both land on 2026-12-11.
  const n1 = st({ notice1At: at("2026-12-04T08:00:00Z") });
  assert.equal(decideUnclosed({ plannedEnd: END }, n1, at("2026-12-10T23:59:00Z"), cfg), "none");
  assert.equal(decideUnclosed({ plannedEnd: END }, n1, at("2026-12-11T00:00:00Z"), cfg), "remind2");
  // 1st delivered late (2026-12-09): the 7-day gap, not end+10, decides.
  const late1 = st({ notice1At: at("2026-12-09T08:00:00Z") });
  assert.equal(decideUnclosed({ plannedEnd: END }, late1, at("2026-12-11T00:00:00Z"), cfg), "none");
  assert.equal(decideUnclosed({ plannedEnd: END }, late1, at("2026-12-15T23:59:00Z"), cfg), "none");
  assert.equal(decideUnclosed({ plannedEnd: END }, late1, at("2026-12-16T00:00:00Z"), cfg), "remind2");

  // 2nd delivered 2026-12-11: end+21 and gap+11 both land on 2026-12-22.
  const n2 = st({ notice1At: at("2026-12-04T08:00:00Z"), notice2At: at("2026-12-11T08:00:00Z") });
  assert.equal(decideUnclosed({ plannedEnd: END }, n2, at("2026-12-21T23:59:00Z"), cfg), "none");
  assert.equal(decideUnclosed({ plannedEnd: END }, n2, at("2026-12-22T00:00:00Z"), cfg), "archive");
  // 2nd delivered late (2026-12-20): the 11-day gap decides.
  const late2 = st({ notice1At: at("2026-12-04T08:00:00Z"), notice2At: at("2026-12-20T08:00:00Z") });
  assert.equal(decideUnclosed({ plannedEnd: END }, late2, at("2026-12-30T23:59:00Z"), cfg), "none");
  assert.equal(decideUnclosed({ plannedEnd: END }, late2, at("2026-12-31T00:00:00Z"), cfg), "archive");

  // Never skips a stage, whatever the age.
  const old = at("2026-01-01T00:00:00Z");
  assert.equal(decideUnclosed({ plannedEnd: old }, none, at("2026-12-15T07:00:00Z"), cfg), "remind1");
  assert.equal(decideUnclosed({ plannedEnd: old }, st({ notice1At: at("2026-12-15T07:00:00Z") }), at("2026-12-15T09:00:00Z"), cfg), "none");
  // Not due before the end day has passed.
  assert.equal(decideUnclosed({ plannedEnd: at("2026-12-20T00:00:00Z") }, none, at("2026-12-15T07:00:00Z"), cfg), "none");

  // Reactivation restarts the clock from the restart day.
  const restarted = st({ restartAt: at("2026-12-10T00:00:00Z") });
  assert.equal(decideUnclosed({ plannedEnd: END }, restarted, at("2026-12-12T23:59:00Z"), cfg), "none");
  assert.equal(decideUnclosed({ plannedEnd: END }, restarted, at("2026-12-13T00:00:00Z"), cfg), "remind1");

  // Label comes from the same function.
  const labels = { none: "none", first_sent: "1st", archives_in: "archives in {n}", archives_next_run: "next run" };
  assert.equal(unclosedLabelText(labels, describeUnclosed({ plannedEnd: END }, none, at("2026-12-05T00:00:00Z"), cfg)), "none");
  assert.equal(unclosedLabelText(labels, describeUnclosed({ plannedEnd: END }, n1, at("2026-12-05T00:00:00Z"), cfg)), "1st");
  assert.equal(unclosedLabelText(labels, describeUnclosed({ plannedEnd: END }, n2, at("2026-12-15T00:00:00Z"), cfg)), "archives in 7");
  assert.equal(unclosedLabelText(labels, describeUnclosed({ plannedEnd: END }, n2, at("2026-12-22T00:00:00Z"), cfg)), "next run");
  assert.equal(describeUnclosed({ plannedEnd: END }, none, at("2026-12-05T10:00:00Z"), cfg).daysOverdue, 4);

  // Env overrides, invalid values fall back.
  const c2 = loadUnclosedConfig({ FM_UNCLOSED_REMIND1_DAYS: "5", FM_UNCLOSED_ARCHIVE_DAYS: "abc", FM_UNCLOSED_MAX_PER_RUN: "2" });
  assert.equal(c2.remind1Days, 5);
  assert.equal(c2.archiveDays, 21);
  assert.equal(c2.maxPerRun, 2);
  assert.equal(unclosedArchiveEnabled({}), false);
  assert.equal(unclosedArchiveEnabled({ FM_UNCLOSED_ARCHIVE_ENABLED: "1" }), true);
}

// ---------- DB fixtures ----------
const ORG = "1pwr_lesotho";
const VEH = "veh_unc";

function hashTables(db: Database.Database): string {
  const h = crypto.createHash("sha256");
  for (const t of ["trips", "missions", "record_mutation_log", "vehicles"]) {
    h.update(JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
  }
  return h.digest("hex");
}

let seq = 0;
const nextSeq = (): string => String(++seq).padStart(3, "0");

function mission(
  db: Database.Database,
  id: string,
  o: { end: string; org?: string; approval?: string; lifecycle?: string; status?: string; tripId?: string | null; creator?: string; ref?: string | null },
): void {
  db.prepare(
    `INSERT INTO missions (id, organization_id, title, destination, departure_date, return_date, approval_status,
       lifecycle_status, status, trip_id, created_by_id, created_by_name, ref)
     VALUES (?, ?, ?, 'Tosing', ?, ?, ?, ?, ?, ?, ?, 'Req Uestor', ?)`,
  ).run(id, o.org ?? ORG, `Mission ${id}`, o.end, o.end, o.approval ?? "approved", o.lifecycle ?? "active", o.status ?? "planned",
    o.tripId ?? null, o.creator ?? "u-req", o.ref === undefined ? `261201-M${nextSeq()}-TOS-LS` : o.ref);
}

function trip(
  db: Database.Database,
  id: string,
  o: { missionId?: string | null; end?: string | null; departed?: boolean; checkin?: string | null; driver?: string; org?: string; lifecycle?: string },
): void {
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_id, driver_name, odo_start, departure_location, destination,
       checkout_at, expected_return_at, mission_id, departed_at, checkin_at, lifecycle_status, ref)
     VALUES (?, ?, ?, ?, 'Dri Ver', 0, 'HQ', 'Tosing', '2026-11-20T08:00:00Z', ?, ?, ?, ?, ?, ?)`,
  ).run(id, o.org ?? ORG, VEH, o.driver ?? "drv-1", o.end === undefined ? null : o.end, o.missionId ?? null,
    o.departed ? "2026-11-21T08:00:00Z" : null, o.checkin ?? null, o.lifecycle ?? "active", `261120-T${nextSeq()}-TOS-LS`);
}

type Sent = { to: string[]; subject: string; text: string };

function mailer(failFor: string[] = [], allFail = false): { fn: (m: Sent) => Promise<{ ok: true } | { ok: false; error: string }>; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    fn: async (m) => {
      sent.push(m);
      if (allFail || m.to.some((e) => failFor.includes(e))) return { ok: false, error: "smtp down" };
      return { ok: true };
    },
  };
}

const count = (db: Database.Database, sql: string): number => (db.prepare(sql).get() as { n: number }).n;

const col = (db: Database.Database, table: string, id: string, c: string): unknown =>
  (db.prepare(`SELECT ${c} AS v FROM ${table} WHERE id = ?`).get(id) as { v: unknown }).v;

async function main(): Promise<void> {
  policy();

  const { getDb } = await import("../src/lib/db");
  const { ensureUnclosedSchema } = await import("../src/lib/unclosed-schema");
  const { runUnclosedArchive } = await import("../src/lib/unclosed-archive-job");
  const { archiveUnclosed, restoreUnclosed } = await import("../src/lib/unclosed-actions");
  const { loadUnclosedCandidates } = await import("../src/lib/unclosed-candidates");
  const db = getDb();

  // ---------- migration is idempotent ----------
  ensureUnclosedSchema(db);
  ensureUnclosedSchema(db);
  const tripCols = (db.prepare("PRAGMA table_info(trips)").all() as Array<{ name: string }>).map((c) => c.name);
  for (const c of ["lifecycle_status", "unclosed_first_notice_at", "unclosed_notice1_at", "unclosed_notice2_at", "unclosed_archived_at", "unclosed_prev_status"]) {
    assert.ok(tripCols.includes(c), `trips.${c}`);
  }

  db.prepare(
    `INSERT OR REPLACE INTO organizations (id,name,code,country,currency,timezone_offset,active,route_origin_lat,route_origin_lng)
     VALUES (?, 'Lesotho','LS','LS','LSL',2,1,0,0)`,
  ).run(ORG);
  db.prepare(
    `INSERT OR REPLACE INTO organizations (id,name,code,country,currency,timezone_offset,active,route_origin_lat,route_origin_lng)
     VALUES ('1pwr_benin','Benin','BJ','BJ','XOF',1,1,0,0)`,
  ).run();
  db.prepare(
    `INSERT INTO vehicles (id,organization_id,code,make,model,license_plate,status,asset_class,is_synthetic)
     VALUES (?,?,'UNC-1','Toyota','Hilux','T','deployed','4wd',0)`,
  ).run(VEH, ORG);
  const user = db.prepare("INSERT INTO users (id, email, name, role, organization_id) VALUES (?, ?, ?, ?, ?)");
  user.run("u-req", "requester@1pwr.test", "Req Uestor", "driver", ORG);
  user.run("u-fleet", "fleetlead@1pwr.test", "Fleet Lead", "fleet_lead", ORG);
  user.run("u-other-fleet", "fleetlead-zm@1pwr.test", "ZM Lead", "fleet_lead", "1pwr_zambia");
  user.run("u-bj", "demandeur@1pwr.test", "Demandeur", "driver", "1pwr_benin");
  db.prepare(
    `INSERT INTO ehs_approved_drivers (id, organization_id, hr_employee_id, email, display_name) VALUES ('drv-1', ?, 'E1', 'driver@1pwr.test', 'Dri Ver')`,
  ).run(ORG);

  // Open items, all well overdue at 2026-12-15 (backlog).
  mission(db, "m-trip-dep", { end: "2026-09-06", tripId: "t-dep" });
  trip(db, "t-dep", { missionId: "m-trip-dep", end: "2026-09-06T21:59:59.000Z", departed: true });
  mission(db, "m-trip-planned", { end: "2026-12-01", tripId: "t-planned" });
  trip(db, "t-planned", { missionId: "m-trip-planned", end: null });
  mission(db, "m-notrip", { end: "2026-09-06" });
  // Never touched: closed or not due.
  mission(db, "m-done", { end: "2026-09-06", tripId: null });
  trip(db, "t-done", { missionId: "m-done", end: "2026-09-06T21:59:59.000Z", departed: true, checkin: "2026-09-07T10:00:00Z" });
  mission(db, "m-completed", { end: "2026-09-06", status: "completed" });
  mission(db, "m-cancelled", { end: "2026-09-06", status: "cancelled" });
  mission(db, "m-rejected", { end: "2026-09-06", approval: "rejected" });
  mission(db, "m-expired", { end: "2026-09-06", lifecycle: "expired_no_trip" });
  mission(db, "m-pending", { end: "2026-09-06", approval: "pending" });
  mission(db, "m-future", { end: "2027-01-10" });
  mission(db, "m-cancel-trip", { end: "2026-09-06" });
  trip(db, "t-cancelled", { missionId: "m-cancel-trip", end: null, lifecycle: "cancelled" });
  trip(db, "t-orphan-closed", { missionId: null, end: "2026-09-06T21:59:59.000Z", checkin: "2026-09-07T10:00:00Z" });

  const cands = loadUnclosedCandidates(db);
  const ids = cands.map((c) => `${c.kind}:${c.id}`).sort();
  assert.deepEqual(ids, [
    "mission:m-notrip",
    "mission:m-cancel-trip",
    "mission:m-future",
    "trip:t-dep",
    "trip:t-planned",
  ].sort(), "candidates: open items only; a trip's mission is not counted twice; closed items excluded");
  assert.equal(cands.find((c) => c.id === "t-planned")?.plannedEnd.toISOString().slice(0, 10), "2026-12-01", "trip falls back to mission return date");

  const NOW = at("2026-12-15T07:00:00Z");
  const base = { baseUrl: "https://fm.test" };

  // ---------- dry-run: no DB bytes change, nothing sent, no addresses printed ----------
  {
    const before = hashTables(db);
    const m = mailer();
    const s = await runUnclosedArchive(db, { now: NOW, dryRun: true, sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(hashTables(db), before, "dry-run changed the database");
    assert.equal(m.sent.length, 0);
    assert.equal(s.dryRun, true);
    assert.equal(s.due.remind1, 4);
    assert.ok(s.items.every((i) => i.outcome === "would_remind1"));
    assert.ok(!JSON.stringify(s).includes("@"), "dry-run output must not contain email addresses");
  }

  // ---------- mail not configured: nothing recorded as sent, nothing archived ----------
  {
    const warn = console.warn;
    console.warn = () => undefined;
    const s = await runUnclosedArchive(db, { now: NOW, archiveEnabled: true, ...base });
    console.warn = warn;
    assert.equal(s.mailAvailable, false);
    assert.equal(s.remindersDelivered, 0);
    assert.equal(s.emailsSent, 0);
    assert.ok(s.remindersNotDelivered > 0);
    // first_notice_at may be stamped; no notice, no archive, no audit entry.
    assert.equal(col(db, "trips", "t-dep", "unclosed_notice1_at"), null);
    assert.equal(col(db, "trips", "t-dep", "lifecycle_status"), "active");
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM record_mutation_log WHERE action LIKE 'unclosed_%'"), 0);
  }

  // ---------- send failure: no stage advance ----------
  {
    const m = mailer([], true);
    const s = await runUnclosedArchive(db, { now: NOW, sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(s.remindersDelivered, 0);
    assert.equal(s.remindersNotDelivered, 4);
    assert.equal(s.archived, 0);
    assert.ok(m.sent.length > 0);
    assert.equal(col(db, "trips", "t-dep", "unclosed_notice1_at"), null);
    assert.equal(col(db, "missions", "m-notrip", "unclosed_notice1_at"), null);
    const failedAudit = db.prepare("SELECT COUNT(*) AS n FROM record_mutation_log WHERE action = 'unclosed_reminder' AND reason LIKE '%not_delivered'").get() as { n: number };
    assert.equal(failedAudit.n, 4);
  }

  // ---------- one of several recipients fails: still delivered ----------
  // (the driver's mailbox bounces; requester and creator get it)
  // ---------- backlog: first run is remind1 only ----------
  const m1 = mailer(["driver@1pwr.test"]);
  const run1 = await runUnclosedArchive(db, { now: NOW, sendMail: m1.fn, archiveEnabled: true, ...base });
  assert.equal(run1.remindersDelivered, 4);
  assert.equal(run1.archived, 0);
  assert.ok(run1.items.every((i) => i.outcome === "remind1_delivered"));
  assert.equal(typeof col(db, "trips", "t-dep", "unclosed_notice1_at"), "string");
  assert.equal(col(db, "trips", "t-dep", "unclosed_notice2_at"), null);
  // One digest per recipient: the requester owns all 4 items, in one email.
  const toRequester = m1.sent.filter((m) => m.to[0] === "requester@1pwr.test");
  assert.equal(toRequester.length, 1, "one digest per recipient per run");
  assert.equal((toRequester[0].text.match(/^- /gm) || []).length, 4);
  assert.ok(toRequester[0].text.includes("https://fm.test/vehicle-requests"));
  assert.ok(toRequester[0].text.includes("261120-T"), "human-readable reference in the email");
  assert.ok(toRequester[0].text.includes("The vehicle had left"), "departed trip flagged");
  assert.ok(!m1.sent.some((m) => m.to[0] === "fleetlead@1pwr.test"), "no fleet cc on the 1st reminder");
  assert.ok(m1.sent.some((m) => m.to[0] === "driver@1pwr.test"), "driver is notified for trips");
  assert.equal(m1.sent[0].subject, "[Fleet Hub] Please close out your overdue trip or mission");

  // ---------- idempotency: same day, again, nothing ----------
  {
    const before = hashTables(db);
    const m = mailer();
    const s = await runUnclosedArchive(db, { now: at("2026-12-15T18:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(m.sent.length, 0);
    assert.equal(s.items.length, 0);
    assert.equal(hashTables(db), before);
  }

  // ---------- gap: +6 days nothing, +7 days remind2 (with fleet cc) ----------
  {
    const m = mailer();
    const s6 = await runUnclosedArchive(db, { now: at("2026-12-21T07:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(s6.items.length, 0);
    const s7 = await runUnclosedArchive(db, { now: at("2026-12-22T07:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(s7.remindersDelivered, 4);
    assert.ok(s7.items.every((i) => i.outcome === "remind2_delivered"));
    assert.ok(m.sent.some((x) => x.to[0] === "fleetlead@1pwr.test" && x.text.includes("copied as fleet management")));
    assert.ok(!m.sent.some((x) => x.to[0] === "fleetlead-zm@1pwr.test"), "fleet leads are scoped to the item's organization");
    assert.ok(m.sent.every((x) => x.subject.startsWith("[Fleet Hub] 2nd reminder")));
    assert.ok(m.sent[0].text.includes("Archive date: on or after 2027-01-02"), "archive date shown on the 2nd reminder");
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM trips WHERE lifecycle_status = 'archived_unclosed'"), 0);
  }

  // ---------- archive: +10 days is too early, +11 days archives (backlog needed both reminders and the gaps) ----------
  const countRows = (): number =>
    (db.prepare("SELECT (SELECT COUNT(*) FROM trips) + (SELECT COUNT(*) FROM missions) AS n").get() as { n: number }).n;
  {
    const rowsBefore = countRows();
    const m = mailer();
    const early = await runUnclosedArchive(db, { now: at("2027-01-01T07:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(early.archived, 0);
    assert.equal(m.sent.length, 0);

    // Archive switched off (default): only reminds, archives nothing.
    const off = await runUnclosedArchive(db, { now: at("2027-01-02T07:00:00Z"), sendMail: m.fn, archiveEnabled: false, ...base });
    assert.equal(off.archived, 0);
    assert.ok(off.items.every((i) => i.outcome === "archive_disabled"));
    assert.equal(m.sent.length, 0);
    assert.equal(col(db, "trips", "t-dep", "lifecycle_status"), "active");

    const dryOn = await runUnclosedArchive(db, { now: at("2027-01-02T07:00:00Z"), dryRun: true, sendMail: m.fn, archiveEnabled: true, ...base });
    assert.ok(dryOn.items.every((i) => i.outcome === "would_archive"));
    assert.equal(col(db, "trips", "t-dep", "lifecycle_status"), "active");

    const on = await runUnclosedArchive(db, { now: at("2027-01-02T07:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(on.archived, 3, "only non-departed trips and no-trip missions are archived; departed trips are excluded");
    assert.ok(m.sent.every((x) => x.subject.startsWith("[Fleet Hub] Archived")));
    assert.equal(countRows(), rowsBefore, "archiving never deletes rows");

    // Departed trip that never checked back in MUST NOT be auto-archived (left to fleet management).
    assert.equal(col(db, "trips", "t-dep", "lifecycle_status"), "active");
    assert.equal(col(db, "trips", "t-dep", "unclosed_archived_at"), null);
    assert.equal(col(db, "missions", "m-trip-dep", "lifecycle_status"), "active");
    assert.equal(col(db, "vehicles", VEH, "status"), "deployed");
    assert.equal(
      archiveUnclosed(db, "trip", "t-dep", "2027-01-02T07:00:00Z", { plannedEnd: "2026-09-06", daysOverdue: 118, recipients: 1, delivered: true, departed: true }).archived,
      false,
      "SQL guard refuses to auto-archive a departed trip even if called directly",
    );

    // Non-departed trip and no-trip mission ARE archived; linked mission archived with non-departed trip.
    assert.equal(col(db, "trips", "t-planned", "lifecycle_status"), "archived_unclosed");
    assert.equal(col(db, "trips", "t-planned", "unclosed_prev_status"), "active");
    assert.equal(typeof col(db, "trips", "t-planned", "unclosed_archived_at"), "string");
    assert.equal(col(db, "missions", "m-trip-planned", "lifecycle_status"), "archived_unclosed");
    assert.equal(col(db, "missions", "m-notrip", "lifecycle_status"), "archived_unclosed");

    // Audit: system actor, stage, recipient COUNT, delivery; no addresses.
    const audit = db.prepare("SELECT * FROM record_mutation_log WHERE action = 'unclosed_archive' AND entity_type = 'trip' AND entity_id = 't-planned'").get() as
      | { actor_id: string; reason: string; after_json: string }
      | undefined;
    assert.ok(audit);
    assert.equal(audit.actor_id, "system");
    const after = JSON.parse(audit.after_json) as Record<string, unknown>;
    assert.equal(after.status, "archived_unclosed");
    assert.equal(after.stage, "archive");
    assert.equal(after.vehicleStatusChanged, false);
    assert.equal(typeof after.recipients, "number");
    assert.ok(!audit.after_json.includes("@"));
    const reminders = db.prepare("SELECT COUNT(*) AS n FROM record_mutation_log WHERE action = 'unclosed_reminder' AND entity_id = 't-dep'").get() as { n: number };
    assert.ok(reminders.n >= 3, "every reminder attempt is audited for departed trips too");
    assert.ok(!(db.prepare("SELECT group_concat(after_json) AS j FROM record_mutation_log WHERE action LIKE 'unclosed_%'").get() as { j: string }).j.includes("@"));

    // Archived rows leave the candidate list; departed trip stays in candidates for fleet management.
    assert.deepEqual(loadUnclosedCandidates(db).map((c) => c.id).sort(), ["m-future", "t-dep"], "archived items leave; departed trip stays");
  }

  // ---------- restore (Reactivate): previous status back, clock restarts ----------
  {
    const actor = { id: "u-fleet", name: "Fleet Lead", role: "fleet_lead", department: "" };
    const rowsBefore = countRows();
    const r = restoreUnclosed(db, "mission", "m-trip-planned", "2027-01-03T08:00:00.000Z", actor, "still needed");
    assert.equal(r.restored, true);
    assert.deepEqual(r.alsoRestored, ["t-planned"]);
    assert.equal(col(db, "missions", "m-trip-planned", "lifecycle_status"), "active");
    assert.equal(col(db, "trips", "t-planned", "lifecycle_status"), "active");
    assert.equal(col(db, "trips", "t-planned", "unclosed_notice1_at"), null);
    assert.equal(col(db, "trips", "t-planned", "unclosed_notice2_at"), null);
    assert.equal(col(db, "trips", "t-planned", "unclosed_prev_status"), null);
    assert.equal(col(db, "trips", "t-planned", "unclosed_first_notice_at"), "2027-01-03T08:00:00.000Z");
    assert.equal(countRows(), rowsBefore);
    assert.equal(restoreUnclosed(db, "mission", "m-trip-planned", "2027-01-03T09:00:00.000Z", actor, "again").restored, false, "restoring twice is a no-op");
    const restoreAudit = db.prepare("SELECT actor_id FROM record_mutation_log WHERE action = 'unclosed_restore' AND entity_id = 't-planned'").get() as { actor_id: string };
    assert.equal(restoreAudit.actor_id, "u-fleet");

    // Not instantly re-archived, not even re-reminded for 3 days.
    const m = mailer();
    const same = await runUnclosedArchive(db, { now: at("2027-01-03T12:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(same.items.filter((i) => i.id === "t-planned").length, 0);
    const d2 = await runUnclosedArchive(db, { now: at("2027-01-05T12:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    assert.equal(d2.items.filter((i) => i.id === "t-planned").length, 0);
    const d3 = await runUnclosedArchive(db, { now: at("2027-01-06T12:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    const again = d3.items.find((i) => i.id === "t-planned");
    assert.equal(again?.stage, "remind1");
    assert.equal(col(db, "trips", "t-planned", "lifecycle_status"), "active");
  }

  // ---------- WhatsApp reminders enabled by default alongside email ----------
  {
    assert.equal(unclosedWhatsappEnabled({}), true, "FM_UNCLOSED_WA_ENABLED defaults to ON");
    assert.equal(unclosedWhatsappEnabled({ FM_UNCLOSED_WA_ENABLED: "1" }), true);
    assert.equal(unclosedWhatsappEnabled({ FM_UNCLOSED_WA_ENABLED: "0" }), false);
    assert.equal(unclosedWhatsappEnabled({ FM_UNCLOSED_WA_ENABLED: "false" }), false);
    assert.equal(
      decideUnclosed({ plannedEnd: at("2026-09-06T00:00:00Z"), departed: true }, { firstNoticeAt: at("2026-12-15T00:00:00Z"), restartAt: null, notice1At: at("2026-12-15T00:00:00Z"), notice2At: at("2026-12-22T00:00:00Z") }, at("2027-02-01T00:00:00Z")),
      "none",
      "departed trips never enter archive stage",
    );
    assert.equal(
      earliestArchiveDay({ plannedEnd: at("2026-09-06T00:00:00Z"), departed: true }, { firstNoticeAt: at("2026-12-15T00:00:00Z"), restartAt: null, notice1At: at("2026-12-15T00:00:00Z"), notice2At: at("2026-12-22T00:00:00Z") }, DEFAULT_UNCLOSED_CONFIG),
      null,
      "departed trips have no earliestArchiveDay",
    );
    mission(db, "m-wa-both", { end: "2027-03-01", org: ORG });
    const mBoth = mailer();
    const waSent: Array<{ organizationId: string; country: string; text: string }> = [];
    const bothRes = await runUnclosedArchive(db, {
      now: at("2027-03-10T07:00:00Z"),
      sendMail: mBoth.fn,
      sendWhatsApp: async (msg) => { waSent.push(msg); return { ok: true }; },
      archiveEnabled: false,
      ...base,
    });
    assert.equal(bothRes.whatsappEnabled, true);
    assert.equal(bothRes.whatsappAvailable, true);
    assert.ok(bothRes.emailsSent >= 1, "email reminder sent");
    assert.equal(bothRes.whatsappSent, 1, "WhatsApp reminder sent alongside email");
    assert.equal(waSent.length, 1);
    assert.equal(waSent[0].organizationId, ORG);
    assert.ok(waSent[0].text.includes("https://fm.test/vehicle-requests"));
  }

  // ---------- Benin items are emailed in French ----------
  {
    mission(db, "m-bj", { end: "2027-02-01", org: "1pwr_benin", creator: "u-bj" });
    const m = mailer();
    await runUnclosedArchive(db, { now: at("2027-02-21T07:00:00Z"), sendMail: m.fn, archiveEnabled: true, ...base });
    const fr = m.sent.find((x) => x.to[0] === "demandeur@1pwr.test");
    assert.ok(fr, "Benin requester emailed");
    assert.ok(fr.subject.includes("Merci de clôturer"));
    assert.ok(fr.text.includes("jours de retard"));
  }

  // ---------- per-run cap ----------
  {
    mission(db, "m-cap1", { end: "2027-02-01" });
    mission(db, "m-cap2", { end: "2027-02-02" });
    const m = mailer();
    const s = await runUnclosedArchive(db, { now: at("2027-02-21T07:00:00Z"), dryRun: true, sendMail: m.fn, cfg: { ...cfg, maxPerRun: 1 }, ...base });
    assert.equal(s.items.filter((i) => i.outcome === "deferred_max_per_run").length, s.deferredMaxPerRun);
    assert.equal(s.items.filter((i) => i.outcome !== "deferred_max_per_run").length, 1);
    assert.equal(s.deferredMaxPerRun, 1);
    assert.equal(s.items.find((i) => i.outcome !== "deferred_max_per_run")?.id, "m-cap1", "most overdue first");
  }

  // ---------- CLI: dry-run by default, read-only, same decisions as the job ----------
  {
    const tsx = path.join(__dirname, "..", "node_modules", ".bin", "tsx");
    const script = path.join(__dirname, "unclosed-archive.ts");
    const run = (args: string[]): string =>
      execFileSync(tsx, [script, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DB_PATH: "" }, cwd: path.join(__dirname, "..") });
    const fileHash = (): string => {
      const h = crypto.createHash("sha256");
      for (const f of [process.env.DB_PATH as string, `${process.env.DB_PATH}-wal`]) if (fs.existsSync(f)) h.update(fs.readFileSync(f));
      return h.digest("hex");
    };
    db.pragma("wal_checkpoint(TRUNCATE)");
    const before = fileHash();
    const report = run(["--db", process.env.DB_PATH as string, "--now", "2027-03-30T07:00:00Z"]);
    assert.equal(fileHash(), before, "CLI dry-run must not change the database bytes");
    assert.ok(report.includes("Dry run: nothing was sent and nothing was written."));
    assert.ok(report.includes("By stage:"));
    assert.ok(!report.includes("@"), "CLI report has no email addresses");
    const apply = (): string => run(["--db", process.env.DB_PATH as string, "--apply", "--now", "2027-03-30T07:00:00Z"]);
    assert.throws(apply, /only allowed in dry-run/);

    // Same stages through exported rows (what `sqlite3 -readonly -json` of --print-query produces).
    const sql = run(["--print-query"]);
    assert.ok(/^SELECT /.test(sql) && !/\b(UPDATE|INSERT|DELETE|DROP)\b/i.test(sql), "print-query is a read-only SELECT");
    const rows = db.prepare(sql.trim().replace(/;$/, "")).all();
    const rowsFile = path.join(tmpDir, "rows.json");
    fs.writeFileSync(rowsFile, JSON.stringify(rows));
    const fromRows = JSON.parse(run(["--rows-json", rowsFile, "--now", "2027-03-30T07:00:00Z", "--json"])) as { counts: Record<string, number>; items: unknown[] };
    const fromDb = JSON.parse(run(["--db", process.env.DB_PATH as string, "--now", "2027-03-30T07:00:00Z", "--json"])) as { due: Record<string, number>; items: unknown[] };
    assert.deepEqual(fromRows.counts, fromDb.due, "rows-json and the database path decide the same stages");
    assert.ok(!JSON.stringify(rows).includes("@"), "exported rows carry no addresses");

    // Pre-migration database (no ref, no unclosed columns, no trip lifecycle): the pre-migration query works.
    const legacyPath = path.join(tmpDir, "legacy.db");
    const BetterSqlite = (await import("better-sqlite3")).default;
    const legacy = new BetterSqlite(legacyPath);
    legacy.exec(`
      CREATE TABLE trips (id TEXT PRIMARY KEY, organization_id TEXT, destination TEXT, checkout_at TEXT, expected_return_at TEXT,
        planned_departure_date TEXT, departed_at TEXT, checkin_at TEXT, mission_id TEXT, driver_id TEXT, driver_name TEXT);
      CREATE TABLE missions (id TEXT PRIMARY KEY, organization_id TEXT, title TEXT, destination TEXT, departure_date TEXT, return_date TEXT,
        approval_status TEXT, lifecycle_status TEXT, status TEXT, trip_id TEXT, created_by_id TEXT, created_by_name TEXT);
      CREATE TABLE users (id TEXT, firebase_uid TEXT, email TEXT, role TEXT, organization_id TEXT);
      CREATE TABLE ehs_approved_drivers (id TEXT, email TEXT);
      CREATE TABLE user_fleet_lead_scopes (user_id TEXT, organization_id TEXT);
      CREATE TABLE record_mutation_log (entity_type TEXT, entity_id TEXT, action TEXT, actor_id TEXT, created_at TEXT);
      INSERT INTO missions VALUES ('lm1', '1pwr_zambia', 'M', 'Lusaka', '2026-10-01', '2026-10-02', 'approved', 'active', 'planned', NULL, 'u1', 'U');
      INSERT INTO trips VALUES ('lt1', '1pwr_lesotho', 'Tosing', '2026-10-01', '2026-10-05T21:59:59Z', NULL, NULL, NULL, NULL, '', '');
    `);
    legacy.close();
    const legacySql = run(["--print-query", "--pre-migration"]);
    const ro = new BetterSqlite(legacyPath, { readonly: true });
    const legacyRows = ro.prepare(legacySql.trim().replace(/;$/, "")).all() as Array<{ id: string }>;
    ro.close();
    assert.deepEqual(legacyRows.map((r) => r.id).sort(), ["lm1", "lt1"]);
    const legacyFile = path.join(tmpDir, "legacy-rows.json");
    fs.writeFileSync(legacyFile, JSON.stringify(legacyRows));
    const legacyOut = JSON.parse(run(["--rows-json", legacyFile, "--now", "2026-12-15T07:00:00Z", "--json"])) as { counts: Record<string, number>; byCountry: Record<string, number> };
    assert.equal(legacyOut.counts.remind1, 2);
    assert.deepEqual(legacyOut.byCountry, { ZM: 1, LS: 1 });
    const legacyHash = crypto.createHash("sha256").update(fs.readFileSync(legacyPath)).digest("hex");
    const legacyReport = run(["--db", legacyPath, "--now", "2026-12-15T07:00:00Z"]);
    assert.ok(legacyReport.includes("1st reminder 2"));
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(legacyPath)).digest("hex"), legacyHash, "dry-run leaves a pre-migration DB untouched");
  }

  // ---------- B1: WhatsApp alone (dry-run bridge or failed email) never marks a reminder delivered ----------
  {
    mission(db, "m-b1-dry", { end: "2027-05-01", org: ORG });
    mission(db, "m-b1-waonly", { end: "2027-05-01", org: ORG });
    // Dry-run WhatsApp bridge ({ok:true, skipped:"dry-run"}) with every email failing.
    const failing = mailer([], true);
    const dry = await runUnclosedArchive(db, {
      now: at("2027-05-10T07:00:00Z"),
      sendMail: failing.fn,
      sendWhatsApp: async () => ({ ok: true, skipped: "dry-run" }),
      archiveEnabled: false,
      ...base,
    });
    assert.equal(col(db, "missions", "m-b1-dry", "unclosed_notice1_at"), null, "dry-run WhatsApp must not record the 1st reminder");
    assert.equal(dry.items.find((i) => i.id === "m-b1-dry")?.outcome, "not_delivered");
    assert.equal(dry.whatsappSent, 0, "a skipped WhatsApp result is not a send");

    // Real WhatsApp group post succeeds but SMTP is not configured: still not delivered.
    let waCalls = 0;
    const waOnly = await runUnclosedArchive(db, {
      now: at("2027-05-11T07:00:00Z"),
      sendWhatsApp: async () => { waCalls += 1; return { ok: true }; },
      archiveEnabled: false,
      ...base,
    });
    assert.equal(waOnly.mailAvailable, false);
    assert.equal(col(db, "missions", "m-b1-waonly", "unclosed_notice1_at"), null, "WhatsApp-only post must not record the 1st reminder");
    assert.equal(waOnly.remindersDelivered, 0);

    // Email works again: reminder is delivered (WhatsApp still sent alongside).
    const ok = mailer();
    const good = await runUnclosedArchive(db, {
      now: at("2027-05-12T07:00:00Z"),
      sendMail: ok.fn,
      sendWhatsApp: async () => ({ ok: true }),
      archiveEnabled: false,
      ...base,
    });
    assert.equal(typeof col(db, "missions", "m-b1-dry", "unclosed_notice1_at"), "string", "email delivery records the reminder");
    assert.ok(good.remindersDelivered >= 1);
  }

  // ---------- B2: reactivating an archived no-trip mission reopens the requests the archive cancelled ----------
  {
    const actor = { id: "u-fleet", name: "Fleet Lead", role: "fleet_lead", department: "" };
    mission(db, "m-b2", { end: "2027-06-01", org: ORG });
    const ins = db.prepare(
      "INSERT INTO vehicle_requests (id, organization_id, requested_by_id, purpose, destination, departure_date, status, mission_id, assigned_vehicle_id, rejection_reason) " +
      "VALUES (?, ?, 'u-req', 'Mission m-b2', 'Tosing', '2027-06-01', ?, 'm-b2', ?, ?)",
    );
    ins.run("vr-b2-open", ORG, "approved", null, "");
    ins.run("vr-b2-manual", ORG, "cancelled", null, "Cancelled by requester");
    ins.run("vr-b2-assigned", ORG, "approved", VEH, "");

    const detail = { plannedEnd: "2027-06-01", daysOverdue: 30, recipients: 1, delivered: true, departed: false };
    assert.equal(archiveUnclosed(db, "mission", "m-b2", "2027-07-05T07:00:00Z", detail).archived, true);
    assert.equal(col(db, "missions", "m-b2", "lifecycle_status"), "archived_unclosed");
    assert.equal(col(db, "vehicle_requests", "vr-b2-open", "status"), "cancelled", "archive cancels the unassigned request");

    const r = restoreUnclosed(db, "mission", "m-b2", "2027-07-06T07:00:00Z", actor, "still needed");
    assert.equal(r.restored, true);
    assert.deepEqual(r.reopenedRequestIds, ["vr-b2-open"]);
    assert.equal(col(db, "missions", "m-b2", "lifecycle_status"), "active");
    assert.equal(col(db, "vehicle_requests", "vr-b2-open", "status"), "approved", "reactivating reopens the request with its previous status");
    assert.equal(col(db, "vehicle_requests", "vr-b2-open", "rejection_reason"), "");
    assert.equal(col(db, "vehicle_requests", "vr-b2-manual", "status"), "cancelled", "a request cancelled by hand earlier stays cancelled");
    assert.equal(col(db, "vehicle_requests", "vr-b2-assigned", "status"), "approved", "assigned request untouched");
  }

  // ---------- the job and its helpers never delete ----------
  for (const f of ["unclosed-archive-job.ts", "unclosed-actions.ts", "unclosed-candidates.ts", "unclosed-archive.ts", "unclosed-email.ts", "unclosed-schema.ts"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "lib", f), "utf8");
    assert.ok(!/\bDELETE\b/i.test(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")), `${f} must not contain DELETE`);
    assert.ok(!/\bDROP\s+TABLE\b/i.test(src), `${f} must not DROP`);
  }

  console.log("unclosed-archive: all checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
