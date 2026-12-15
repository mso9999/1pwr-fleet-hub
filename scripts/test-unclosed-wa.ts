/**
 * WhatsApp reminders for unclosed trips/missions: switches, DM vs group, French for Benin, failure
 * rules (never blocks email or stage advance), retry, no duplicates, max tries, dry-run privacy.
 * Fake sender and fake mail only; temp DB. Run: npm run test:unclosed-wa
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-unclosed-wa-"));
process.env.DB_PATH = path.join(tmpDir, "test.db");
for (const k of ["FM_SMTP_HOST", "FM_SMTP_USER", "FM_SMTP_PASSWORD", "FM_UNCLOSED_ARCHIVE_ENABLED", "FM_UNCLOSED_WA_ENABLED", "FM_UNCLOSED_WA_DM_ENABLED", "WA_BRIDGE_URL", "WA_BRIDGE_SECRET"]) delete process.env[k];

const ORG = "1pwr_lesotho";
const BJ = "1pwr_benin";
const VEH = "veh_wa";
const at = (iso: string): Date => new Date(iso);
const PHONE_LS = "26658123456";
const ENV = { WA_BRIDGE_GROUP_JID_BY_ORG: "LS=111@g.us,BJ=222@g.us" };
const D1 = at("2026-12-15T07:00:00Z");
const D2 = at("2026-12-16T07:00:00Z");
const D3 = at("2026-12-17T07:00:00Z");
const D4 = at("2026-12-18T07:00:00Z");
const D8 = at("2026-12-22T07:00:00Z");

type Mail = { to: string[]; subject: string; text: string };
function mailer(fail = false): { fn: (m: Mail) => Promise<{ ok: true } | { ok: false; error: string }>; sent: Mail[] } {
  const sent: Mail[] = [];
  return { sent, fn: async (m) => { sent.push(m); return fail ? { ok: false, error: "smtp down" } : { ok: true }; } };
}
type Call = { jid: string; text: string };
function wa(mode: "ok" | "fail" | "bridge-dry" = "ok"): { fn: (jid: string, text: string) => Promise<{ ok: boolean; error?: string; skipped?: string }>; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fn: async (jid, text) => {
      calls.push({ jid, text });
      if (mode === "fail") return { ok: false, error: `bridge 502 for ${jid}` };
      if (mode === "bridge-dry") return { ok: true, skipped: "bridge-dry-run" };
      return { ok: true };
    },
  };
}
const hr = async () => [{ email: "requester@1pwr.test", phone: "+266 5812 3456" }, { email: "fleetlead@1pwr.test", phone: "058123456" }];

function mission(db: Database.Database, id: string, o: { org?: string; creator: string; ref: string }): void {
  db.prepare(
    `INSERT INTO missions (id, organization_id, title, destination, departure_date, return_date, approval_status,
       lifecycle_status, status, trip_id, created_by_id, created_by_name, ref)
     VALUES (?, ?, ?, 'Tosing', '2026-09-06', '2026-09-06', 'approved', 'active', 'planned', NULL, ?, ?, ?)`,
  ).run(id, o.org ?? ORG, `Mission ${id}`, o.creator, o.creator, o.ref);
}
const col = (db: Database.Database, id: string, c: string): unknown => (db.prepare(`SELECT ${c} AS v FROM missions WHERE id = ?`).get(id) as { v: unknown }).v;
const hash = (db: Database.Database): string =>
  crypto.createHash("sha256").update(JSON.stringify(["trips", "missions", "record_mutation_log"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()))).digest("hex");

async function main(): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  const { runUnclosedArchive } = await import("../src/lib/unclosed-archive-job");
  const { normalisePhone, unclosedWaEnabled, unclosedWaDmEnabled, WA_MAX_TRIES } = await import("../src/lib/unclosed-wa");
  const db = getDb();

  // ---------- pure bits ----------
  assert.equal(normalisePhone("+266 5812 3456"), PHONE_LS);
  assert.equal(normalisePhone("00229 97 00 11 22"), "22997001122");
  assert.equal(normalisePhone("058123456"), null, "local format without country code is not usable");
  assert.equal(normalisePhone("12345"), null);
  assert.equal(normalisePhone(null), null);
  assert.equal(unclosedWaEnabled({}), false);
  assert.equal(unclosedWaEnabled({ FM_UNCLOSED_WA_ENABLED: "1" }), true);
  assert.equal(unclosedWaDmEnabled({}), false);

  for (const [id, name, code, cur] of [[ORG, "Lesotho", "LS", "LSL"], [BJ, "Benin", "BJ", "XOF"]]) {
    db.prepare(`INSERT OR REPLACE INTO organizations (id,name,code,country,currency,timezone_offset,active,route_origin_lat,route_origin_lng) VALUES (?,?,?,?,?,2,1,0,0)`).run(id, name, code, code, cur);
  }
  const user = db.prepare("INSERT OR REPLACE INTO users (id, email, name, role, organization_id) VALUES (?, ?, ?, ?, ?)");
  user.run("u-req", "requester@1pwr.test", "Req Uestor", "driver", ORG);
  user.run("u-req2", "second@1pwr.test", "Sec Ond", "driver", ORG);
  user.run("u-fleet", "fleetlead@1pwr.test", "Fleet Lead", "fleet_lead", ORG);
  user.run("u-bj", "demandeur@1pwr.test", "Demandeur Bj", "driver", BJ);

  const reset = (): void => {
    db.exec("DELETE FROM trips; DELETE FROM missions; DELETE FROM record_mutation_log;");
    mission(db, "m-ls", { creator: "u-req", ref: "260906-M001-TOS-LS" });
    mission(db, "m-bj", { org: BJ, creator: "u-bj", ref: "260906-M002-TOS-BJ" });
  };
  const base = { baseUrl: "https://fm.test", waBackoffMs: 0, waEnv: ENV, hrDirectory: hr };

  // ---------- disabled: no WA call at all ----------
  reset();
  {
    const m = mailer(); const w = wa();
    const s = await runUnclosedArchive(db, { now: D1, sendMail: m.fn, waEnabled: false, waSender: w.fn, ...base });
    assert.equal(w.calls.length, 0);
    assert.equal(s.wa, undefined);
    assert.equal(m.sent.length > 0, true);
    assert.ok(col(db, "m-ls", "unclosed_notice1_at"));
  }

  // ---------- dry run: nothing sent, nothing written, no phone/name/jid in output ----------
  reset();
  {
    const m = mailer(); const w = wa(); const before = hash(db);
    const s = await runUnclosedArchive(db, { now: D1, dryRun: true, sendMail: m.fn, waEnabled: true, waDmEnabled: true, waSender: w.fn, ...base });
    assert.equal(hash(db), before);
    assert.equal(w.calls.length + m.sent.length, 0);
    assert.ok(s.wa);
    assert.equal(s.wa.dmMessages, 1, "LS requester has a phone");
    assert.equal(s.wa.groupPosts, 1, "BJ requester has none: named in the BJ group post");
    assert.deepEqual(s.wa.byCountry.LS.remind1.refs, ["260906-M001-TOS-LS"]);
    assert.equal(s.wa.byCountry.LS.remind1.dmItems, 1);
    assert.equal(s.wa.byCountry.BJ.remind1.groupItems, 1);
    const out = JSON.stringify(s);
    for (const bad of [PHONE_LS, "Req Uestor", "Demandeur", "@", "111", "222"]) assert.ok(!out.includes(bad), `dry-run output leaks ${bad}`);
  }

  // ---------- enabled: DM for LS, French group post naming the person for BJ; email unaffected ----------
  reset();
  {
    const m = mailer(); const w = wa();
    const s = await runUnclosedArchive(db, { now: D1, sendMail: m.fn, waEnabled: true, waDmEnabled: true, waSender: w.fn, ...base });
    assert.equal(w.calls.length, 2);
    const dm = w.calls.find((c) => c.jid === `${PHONE_LS}@s.whatsapp.net`)!;
    assert.ok(dm, "DM to the digits jid");
    assert.match(dm.text, /260906-M001-TOS-LS/);
    assert.match(dm.text, /Tosing/);
    assert.match(dm.text, /2026-09-06/);
    assert.match(dm.text, /days overdue/);
    assert.match(dm.text, /Archive date/);
    assert.match(dm.text, /https:\/\/fm\.test\/vehicle-requests/);
    assert.ok(!dm.text.includes("Demandeur"), "DM digest holds only the person's own items");
    const grp = w.calls.find((c) => c.jid === "222@g.us")!;
    assert.ok(grp);
    assert.match(grp.text, /Rappel Fleet Hub/);
    assert.match(grp.text, /jours de retard/);
    assert.match(grp.text, /Pour : Demandeur Bj/);
    assert.ok(!grp.text.includes("Req Uestor"));
    assert.equal(s.wa!.sent, 2);
    assert.ok(col(db, "m-ls", "unclosed_wa1_at") && col(db, "m-bj", "unclosed_wa1_at"));
    assert.ok(col(db, "m-ls", "unclosed_notice1_at"), "email advanced the stage");

    // 2nd reminder a week later: mentions fleet management (EN and FR).
    const w2 = wa();
    await runUnclosedArchive(db, { now: D8, sendMail: m.fn, waEnabled: true, waDmEnabled: true, waSender: w2.fn, ...base });
    assert.match(w2.calls.find((c) => c.jid.startsWith(PHONE_LS))!.text, /2nd reminder[\s\S]*Fleet management is copied/);
    assert.match(w2.calls.find((c) => c.jid === "222@g.us")!.text, /direction de la flotte/);
    assert.ok(col(db, "m-ls", "unclosed_wa2_at"));
    // no phone appears in any audit entry
    const audit = (db.prepare("SELECT after_json AS a FROM record_mutation_log WHERE action = 'unclosed_wa'").all() as Array<{ a: string }>);
    assert.ok(audit.length >= 4);
    for (const r of audit) for (const bad of [PHONE_LS, "@", "Req Uestor", "Demandeur"]) assert.ok(!String(r.a).includes(bad), `audit leaks ${bad}`);
  }

  // ---------- group mode (DM off): everyone is named, one post per country per run ----------
  reset();
  mission(db, "m-ls2", { creator: "u-req2", ref: "260906-M003-TOS-LS" });
  {
    const m = mailer(); const w = wa();
    await runUnclosedArchive(db, { now: D1, sendMail: m.fn, waEnabled: true, waSender: w.fn, ...base });
    const ls = w.calls.filter((c) => c.jid === "111@g.us");
    assert.equal(ls.length, 1, "at most one group post per country per run");
    assert.match(ls[0].text, /M001-TOS-LS[\s\S]*Req Uestor/);
    assert.match(ls[0].text, /M003-TOS-LS[\s\S]*Sec Ond/);
    assert.equal(w.calls.filter((c) => c.jid.endsWith("@s.whatsapp.net")).length, 0);
  }

  // ---------- no group configured and no phone: skipped with a reason, email unaffected ----------
  reset();
  {
    const m = mailer(); const w = wa();
    const s = await runUnclosedArchive(db, { now: D1, sendMail: m.fn, waEnabled: true, waSender: w.fn, ...base, waEnv: {} });
    assert.equal(w.calls.length, 0);
    assert.equal(s.wa!.skipped, 2);
    assert.ok(s.wa!.items.every((i) => i.outcome === "skipped_no_group"));
    assert.equal(col(db, "m-ls", "unclosed_wa1_tries"), 0, "a skip is not a try");
    assert.ok(col(db, "m-ls", "unclosed_notice1_at"));
    assert.ok(db.prepare("SELECT 1 FROM record_mutation_log WHERE action='unclosed_wa' AND reason LIKE '%skipped_no_group'").get());
  }

  // ---------- WA failure: email and stage advance unaffected; retried on later runs; then no duplicates ----------
  reset();
  {
    const m = mailer(); const bad = wa("fail");
    const s = await runUnclosedArchive(db, { now: D1, sendMail: m.fn, waEnabled: true, waSender: bad.fn, ...base });
    assert.equal(bad.calls.length, 4, "2 messages x 2 in-call attempts");
    assert.equal(s.wa!.failed, 2);
    assert.ok(m.sent.length > 0);
    assert.ok(col(db, "m-ls", "unclosed_notice1_at"), "stage advanced on email delivery");
    assert.equal(col(db, "m-ls", "unclosed_wa1_at"), null);
    assert.equal(col(db, "m-ls", "unclosed_wa1_tries"), 1);

    const good = wa(); const mailsBefore = m.sent.length;
    const s2 = await runUnclosedArchive(db, { now: D2, sendMail: m.fn, waEnabled: true, waSender: good.fn, ...base });
    assert.equal(m.sent.length, mailsBefore, "retry day sends no email");
    assert.equal(good.calls.length, 2);
    assert.equal(s2.wa!.sent, 2);
    assert.ok(col(db, "m-ls", "unclosed_wa1_at"));
    assert.equal(col(db, "m-ls", "unclosed_wa1_tries"), 2);

    const again = wa();
    const s3 = await runUnclosedArchive(db, { now: D3, sendMail: m.fn, waEnabled: true, waSender: again.fn, ...base });
    assert.equal(again.calls.length, 0, "never sent twice once delivered");
    assert.equal(s3.wa!.alreadyDone, 2);
  }

  // ---------- max tries ----------
  reset();
  {
    const m = mailer(); const bad = wa("fail");
    for (const d of [D1, D2, D3]) await runUnclosedArchive(db, { now: d, sendMail: m.fn, waEnabled: true, waSender: bad.fn, ...base });
    assert.equal(col(db, "m-ls", "unclosed_wa1_tries"), WA_MAX_TRIES);
    const n = bad.calls.length;
    const s = await runUnclosedArchive(db, { now: D4, sendMail: m.fn, waEnabled: true, waSender: bad.fn, ...base });
    assert.equal(bad.calls.length, n, "no more attempts after the max");
    assert.equal(s.wa!.maxAttempts, 2);
    assert.ok(col(db, "m-ls", "unclosed_notice1_at"), "email stage unaffected");
    const finals = (db.prepare("SELECT after_json AS a FROM record_mutation_log WHERE action='unclosed_wa'").all() as Array<{ a: string }>).filter((r) => JSON.parse(r.a).final === true);
    assert.equal(finals.length, 2);
  }

  // ---------- WA success alone never advances a stage ----------
  reset();
  {
    const m = mailer(true); const w = wa();
    await runUnclosedArchive(db, { now: D1, sendMail: m.fn, waEnabled: true, waSender: w.fn, ...base });
    assert.equal(col(db, "m-ls", "unclosed_notice1_at"), null, "email failed: stage not advanced");
    assert.ok(col(db, "m-ls", "unclosed_wa1_at"));
    const ok = mailer(); const w2 = wa();
    await runUnclosedArchive(db, { now: D2, sendMail: ok.fn, waEnabled: true, waSender: w2.fn, ...base });
    assert.ok(col(db, "m-ls", "unclosed_notice1_at"), "email retried and advanced");
    assert.equal(w2.calls.length, 0, "WA already delivered for this stage");
  }

  // ---------- bridge dry-run (WA_BRIDGE_DRY_RUN): nothing recorded as delivered ----------
  reset();
  {
    const m = mailer(); const w = wa("bridge-dry");
    const s = await runUnclosedArchive(db, { now: D1, sendMail: m.fn, waEnabled: true, waSender: w.fn, ...base });
    assert.equal(col(db, "m-ls", "unclosed_wa1_at"), null);
    assert.equal(col(db, "m-ls", "unclosed_wa1_tries"), 0);
    assert.ok(s.wa!.items.every((i) => i.outcome === "skipped_bridge_dry_run"));
  }

  // ---------- no mail channel: WA is not sent either ----------
  reset();
  {
    const w = wa(); const warn = console.warn; console.warn = () => undefined;
    const s = await runUnclosedArchive(db, { now: D1, waEnabled: true, waSender: w.fn, ...base });
    console.warn = warn;
    assert.equal(w.calls.length, 0);
    assert.equal(s.wa!.inactiveReason, "mail_unavailable");
  }

  console.log("test-unclosed-wa: all passed");
}

main().catch((e) => { console.error(e); process.exit(1); });
