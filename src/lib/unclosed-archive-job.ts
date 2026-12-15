/**
 * Daily pass over trips and missions that were never closed out after their planned end:
 * 1st reminder, 2nd reminder, then archive (status `archived_unclosed`, never deleted).
 * The stage for each item comes from decideUnclosed (src/lib/unclosed-archive.ts), the same
 * pure function the Needs close-out tile reads.
 *
 * Safety rules:
 *  - a reminder counts only when sendMail returned ok for at least one recipient;
 *  - without a mail channel nothing is recorded as sent and nothing is ever archived;
 *  - archiving also needs FM_UNCLOSED_ARCHIVE_ENABLED=1 (default off: the job only reminds);
 *  - dryRun reads only: no email, no database write.
 */
import type Database from "better-sqlite3";
import { mailerConfigured, sendMail, type MailMessage, type MailResult } from "@/lib/mailer";
import { refLabel } from "@/lib/human-ref";
import {
  describeUnclosed,
  earliestArchiveDay,
  loadUnclosedConfig,
  unclosedArchiveEnabled,
  type UnclosedConfig,
  type UnclosedKind,
  type UnclosedStage,
} from "@/lib/unclosed-archive";
import { loadItemDetail, loadUnclosedCandidates, type UnclosedCandidate, type UnclosedItemDetail } from "@/lib/unclosed-candidates";
import { planUnclosed, type DueItem } from "@/lib/unclosed-plan";
import { archiveUnclosed, recordReminder, stampFirstNotice } from "@/lib/unclosed-actions";
import { digestSubject, digestText, emailLocaleFor, type DigestItem, type DigestStage } from "@/lib/unclosed-email";
import type { Locale } from "@/i18n/messages";
import { fetchHrEmployeeDirectory } from "@/lib/hr-directory-client";
import { resolveApprovalGroupJid } from "@/lib/wa-approval-routing";
import { waBridgeConfig } from "@/lib/wa-bridge";
import {
  WA_MAX_TRIES,
  bridgeSender,
  emptyWaSummary,
  executeWa,
  normalisePhone,
  planWa,
  unclosedWaDmEnabled,
  unclosedWaEnabled,
  type HrPerson,
  type WaSender,
  type WaStage,
  type WaSummary,
  type WaTarget,
} from "@/lib/unclosed-wa";

export type SendMailFn = (message: MailMessage) => Promise<MailResult>;

export interface UnclosedRunOptions {
  now?: Date;
  dryRun?: boolean;
  sendMail?: SendMailFn;
  cfg?: UnclosedConfig;
  /** Overrides FM_UNCLOSED_ARCHIVE_ENABLED (tests). */
  archiveEnabled?: boolean;
  /** Overrides the mail-channel check (tests that inject sendMail are treated as configured). */
  baseUrl?: string;
  /** Overrides FM_UNCLOSED_WA_ENABLED (tests). */
  waEnabled?: boolean;
  /** Overrides FM_UNCLOSED_WA_DM_ENABLED (tests). */
  waDmEnabled?: boolean;
  /** Fake sender for tests; when set the bridge env is not required. */
  waSender?: WaSender;
  /** Staff phone source for 1:1 messages (default: the HR directory). */
  hrDirectory?: () => Promise<HrPerson[] | null>;
  /** Backoff between the two in-call WA attempts, ms (tests use 0). */
  waBackoffMs?: number;
  /** Routing env for the WA group map (tests). */
  waEnv?: Record<string, string | undefined>;
}

export type ItemOutcome =
  | "would_remind1"
  | "would_remind2"
  | "would_archive"
  | "remind1_delivered"
  | "remind2_delivered"
  | "not_delivered"
  | "archived"
  | "archive_disabled"
  | "mail_unavailable"
  | "deferred_max_per_run";

export interface UnclosedRunItem {
  kind: UnclosedKind;
  id: string;
  /** Human-readable reference, or the short id when the reference is not set. */
  ref: string;
  country: string;
  stage: Exclude<UnclosedStage, "none">;
  daysOverdue: number;
  /** How many people would be / were emailed (never their addresses). */
  recipients: number;
  departed: boolean;
  outcome: ItemOutcome;
}

export interface UnclosedRunSummary {
  dryRun: boolean;
  ranAt: string;
  archiveEnabled: boolean;
  mailAvailable: boolean;
  evaluated: number;
  /** Items with a stage due, before the per-run cap. */
  due: Record<"remind1" | "remind2" | "archive", number>;
  dueByKind: Record<UnclosedKind, number>;
  dueByCountry: Record<string, number>;
  remindersDelivered: number;
  remindersNotDelivered: number;
  archived: number;
  emailsSent: number;
  emailFailures: number;
  deferredMaxPerRun: number;
  items: UnclosedRunItem[];
  /** WhatsApp reminders (counts and references only); absent when FM_UNCLOSED_WA_ENABLED is off. */
  wa?: WaSummary;
}

function userEmail(db: Database.Database, userId: string): string | null {
  const id = userId.trim();
  if (!id) return null;
  if (id.includes("@")) return id.toLowerCase();
  const row = db.prepare("SELECT email FROM users WHERE id = ? OR firebase_uid = ?").get(id, id) as { email?: string } | undefined;
  const email = String(row?.email || "").trim().toLowerCase();
  return email.includes("@") ? email : null;
}

function tripCreatorId(db: Database.Database, tripId: string): string {
  const row = db
    .prepare(
      `SELECT actor_id FROM record_mutation_log
       WHERE entity_type = 'trip' AND entity_id = ? AND action = 'create' ORDER BY created_at ASC LIMIT 1`,
    )
    .get(tripId) as { actor_id?: string } | undefined;
  return String(row?.actor_id || "");
}

function fleetLeadEmails(db: Database.Database, organizationId: string): string[] {
  const rows = db
    .prepare(
      `SELECT lower(trim(email)) AS email FROM users
         WHERE lower(role) = 'fleet_lead' AND organization_id = ? AND email LIKE '%@%'
       UNION
       SELECT lower(trim(u.email)) FROM user_fleet_lead_scopes s JOIN users u ON u.id = s.user_id
         WHERE s.organization_id = ? AND u.email LIKE '%@%'`,
    )
    .all(organizationId, organizationId) as Array<{ email: string }>;
  return rows.map((r) => r.email);
}

interface Recipients {
  direct: string[];
  fleet: string[];
}

function recipientsFor(db: Database.Database, c: UnclosedCandidate, detail: UnclosedItemDetail, stage: DigestStage): Recipients {
  const direct = new Set<string>();
  const requester = userEmail(db, detail.requesterId);
  if (requester) direct.add(requester);
  if (c.kind === "trip") {
    if (detail.driverEmail) direct.add(detail.driverEmail);
    const creator = userEmail(db, tripCreatorId(db, c.id));
    if (creator) direct.add(creator);
  }
  const fleet: string[] = [];
  if (stage !== "remind1") {
    for (const e of fleetLeadEmails(db, c.organizationId)) if (!direct.has(e)) fleet.push(e);
  }
  return { direct: [...direct], fleet };
}

const ymd = (d: Date): string => d.toISOString().slice(0, 10);

export async function runUnclosedArchive(db: Database.Database, opts: UnclosedRunOptions = {}): Promise<UnclosedRunSummary> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const dryRun = !!opts.dryRun;
  const cfg = opts.cfg ?? loadUnclosedConfig();
  const archiveEnabled = opts.archiveEnabled ?? unclosedArchiveEnabled();
  const mail: SendMailFn = opts.sendMail ?? sendMail;
  const mailAvailable = opts.sendMail ? true : mailerConfigured();
  const baseUrl = opts.baseUrl || process.env.FLEET_PUBLIC_BASE_URL || "https://fm.1pwrafrica.com";

  const summary: UnclosedRunSummary = {
    dryRun,
    ranAt: nowIso,
    archiveEnabled,
    mailAvailable,
    evaluated: 0,
    due: { remind1: 0, remind2: 0, archive: 0 },
    dueByKind: { trip: 0, mission: 0 },
    dueByCountry: {},
    remindersDelivered: 0,
    remindersNotDelivered: 0,
    archived: 0,
    emailsSent: 0,
    emailFailures: 0,
    deferredMaxPerRun: 0,
    items: [],
  };

  const candidates = loadUnclosedCandidates(db);
  summary.evaluated = candidates.length;

  for (const c of candidates) {
    if (!dryRun && !c.state.firstNoticeAt && describeUnclosed(c, c.state, now, cfg).daysOverdue >= 1) {
      stampFirstNotice(db, c.kind, c.id, nowIso);
    }
  }
  const plan = planUnclosed(candidates, now, cfg);
  summary.due = plan.counts;
  summary.dueByKind = plan.byKind;
  summary.dueByCountry = plan.byCountry;
  const run = plan.due.slice(0, cfg.maxPerRun);
  for (const d of plan.due.slice(cfg.maxPerRun)) {
    summary.deferredMaxPerRun += 1;
    summary.items.push(itemRow(d, 0, "deferred_max_per_run"));
  }

  interface Work {
    due: DueItem;
    detail: UnclosedItemDetail;
    recipients: Recipients;
    delivered: boolean;
    outcome: ItemOutcome;
  }
  const work: Work[] = run.map((d) => {
    const detail = loadItemDetail(db, d.c);
    return { due: d, detail, recipients: recipientsFor(db, d.c, detail, d.stage), delivered: false, outcome: "not_delivered" };
  });

  // Archive needs the feature switch and a working mail channel; otherwise it is a no-op.
  const sendable = work.filter((w) => {
    if (w.due.stage !== "archive") return true;
    if (!archiveEnabled) {
      w.outcome = "archive_disabled";
      return false;
    }
    if (!mailAvailable) {
      w.outcome = "mail_unavailable";
      return false;
    }
    return true;
  });

  if (dryRun) {
    for (const w of sendable) {
      w.outcome = w.due.stage === "remind1" ? "would_remind1" : w.due.stage === "remind2" ? "would_remind2" : "would_archive";
    }
  } else if (!mailAvailable) {
    for (const w of sendable) w.outcome = "mail_unavailable";
    summary.remindersNotDelivered += sendable.length;
    if (sendable.length > 0) {
      console.warn(`[unclosed-archive] mail not configured (FM_SMTP_*): ${sendable.length} reminder(s) not delivered; nothing recorded as sent, nothing archived`);
    }
  } else {
    // One digest per person (and language) per run.
    interface Group { email: string; locale: Locale; items: Array<{ w: Work; digest: DigestItem }> }
    const groups = new Map<string, Group>();
    for (const w of sendable) {
      const locale = emailLocaleFor(w.due.c.country);
      const view = describeUnclosed(w.due.c, w.due.c.state, now, cfg);
      const archiveOn =
        w.due.stage === "archive"
          ? null
          : earliestArchiveDay(w.due.c, { ...w.due.c.state, notice2At: w.due.c.state.notice2At ?? now }, cfg);
      const base = {
        stage: w.due.stage,
        kind: w.due.c.kind,
        label: refLabel({ ref: w.due.c.ref, id: w.due.c.id }),
        destination: w.detail.destination || w.due.c.destination,
        plannedEnd: w.due.c.plannedEnd,
        daysOverdue: view.daysOverdue,
        departed: w.due.c.departed,
        archiveOn,
      };
      const add = (email: string, ccFleet: boolean) => {
        const key = `${email}|${locale}`;
        const g = groups.get(key) ?? { email, locale, items: [] };
        g.items.push({ w, digest: { ...base, ccFleet } });
        groups.set(key, g);
      };
      for (const e of w.recipients.direct) add(e, false);
      for (const e of w.recipients.fleet) add(e, true);
    }
    const reached = new Map<Work, number>();
    for (const g of groups.values()) {
      const digests = g.items.map((i) => i.digest);
      const result = await mail({
        to: [g.email],
        subject: digestSubject(digests, g.locale),
        text: digestText(digests, g.locale, baseUrl),
      });
      if (result.ok) summary.emailsSent += 1;
      else summary.emailFailures += 1;
      if (result.ok) for (const i of g.items) reached.set(i.w, (reached.get(i.w) ?? 0) + 1);
    }
    for (const w of sendable) {
      const delivered = (reached.get(w) ?? 0) > 0;
      w.delivered = delivered;
      const recipients = w.recipients.direct.length + w.recipients.fleet.length;
      const view = describeUnclosed(w.due.c, w.due.c.state, now, cfg);
      const detail = {
        plannedEnd: ymd(w.due.c.plannedEnd),
        daysOverdue: view.daysOverdue,
        recipients,
        delivered,
        departed: w.due.c.departed,
      };
      if (w.due.stage === "archive") {
        // Both reminders were delivered earlier; the archive notice itself is best effort.
        const res = archiveUnclosed(db, w.due.c.kind, w.due.c.id, nowIso, detail);
        w.outcome = res.archived ? "archived" : "not_delivered";
        if (res.archived) summary.archived += 1;
      } else {
        recordReminder(db, w.due.c.kind, w.due.c.id, nowIso, {
          stage: w.due.stage,
          plannedEnd: detail.plannedEnd,
          daysOverdue: detail.daysOverdue,
          recipients,
          delivered,
          departed: w.due.c.departed,
          ...(delivered ? {} : { error: recipients === 0 ? "no recipients" : "send failed" }),
        });
        if (delivered) {
          summary.remindersDelivered += 1;
          w.outcome = w.due.stage === "remind1" ? "remind1_delivered" : "remind2_delivered";
        } else {
          summary.remindersNotDelivered += 1;
          w.outcome = "not_delivered";
        }
      }
    }
  }

  for (const w of work) {
    summary.items.push(itemRow(w.due, w.recipients.direct.length + w.recipients.fleet.length, w.outcome));
  }

  // WhatsApp runs after the email pass and can never change what the email pass did.
  const waOn = opts.waEnabled ?? unclosedWaEnabled();
  if (waOn) {
    try {
      summary.wa = await runWaPhase(db, {
        opts, now, nowIso, dryRun, cfg, baseUrl, mailAvailable, candidates,
        runKeys: new Map(work.map((w) => [`${w.due.c.kind}:${w.due.c.id}`, w.due.stage])),
      });
    } catch (err) {
      console.warn(`[unclosed-wa] WhatsApp phase failed: ${err instanceof Error ? err.message : String(err)}`);
      summary.wa = { ...emptyWaSummary({ enabled: true, dmEnabled: false, bridgeConfigured: false }), inactiveReason: "error" };
    }
  }
  return summary;
}

interface WaPhaseCtx {
  opts: UnclosedRunOptions;
  now: Date;
  nowIso: string;
  dryRun: boolean;
  cfg: UnclosedConfig;
  baseUrl: string;
  mailAvailable: boolean;
  candidates: UnclosedCandidate[];
  runKeys: Map<string, DigestStage>;
}

interface WaRow {
  n1: string | null; n2: string | null; w1: string | null; w2: string | null; t1: number; t2: number;
}

function readWaRow(db: Database.Database, c: UnclosedCandidate): WaRow {
  const table = c.kind === "trip" ? "trips" : "missions";
  try {
    const r = db
      .prepare(
        `SELECT unclosed_notice1_at AS n1, unclosed_notice2_at AS n2, unclosed_wa1_at AS w1, unclosed_wa2_at AS w2,
                COALESCE(unclosed_wa1_tries, 0) AS t1, COALESCE(unclosed_wa2_tries, 0) AS t2 FROM ${table} WHERE id = ?`,
      )
      .get(c.id) as WaRow | undefined;
    if (r) return r;
  } catch {
    /* database not migrated yet (read-only dry run on an old copy): no WA state */
  }
  return { n1: c.state.notice1At?.toISOString() ?? null, n2: c.state.notice2At?.toISOString() ?? null, w1: null, w2: null, t1: 0, t2: 0 };
}

function personName(db: Database.Database, email: string, hints: Record<string, string>): string {
  try {
    const r = db.prepare("SELECT name, first_name, last_name FROM users WHERE lower(email) = ?").get(email) as
      | { name?: string; first_name?: string; last_name?: string }
      | undefined;
    const n = String(r?.name || "").trim() || `${r?.first_name ?? ""} ${r?.last_name ?? ""}`.trim();
    if (n) return n;
  } catch {
    /* fall through */
  }
  return hints[email]?.trim() || email.split("@")[0];
}

async function runWaPhase(db: Database.Database, x: WaPhaseCtx): Promise<WaSummary> {
  const { opts, now, dryRun, cfg } = x;
  const dmEnabled = opts.waDmEnabled ?? unclosedWaDmEnabled();
  const sender = opts.waSender ?? bridgeSender();
  const configured = !!opts.waSender || !!waBridgeConfig();
  const summary = emptyWaSummary({ enabled: true, dmEnabled, bridgeConfigured: configured });
  if (!dryRun && !x.mailAvailable) return { ...summary, inactiveReason: "mail_unavailable" };
  if (!dryRun && !configured) return { ...summary, inactiveReason: "bridge_not_configured" };

  const targets: WaTarget[] = [];
  for (const c of x.candidates) {
    const key = `${c.kind}:${c.id}`;
    const due = x.runKeys.get(key);
    if (due === "archive") continue;
    const row = readWaRow(db, c);
    const stage: WaStage | null = due === "remind1" ? 1 : due === "remind2" ? 2 : row.n2 ? 2 : row.n1 ? 1 : null;
    if (!stage) continue;
    if ((stage === 1 ? row.w1 : row.w2) || (stage === 1 ? row.t1 : row.t2) >= WA_MAX_TRIES) {
      if (stage === 1 ? row.w1 : row.w2) summary.alreadyDone += 1;
      else summary.maxAttempts += 1;
      continue;
    }
    const detail = loadItemDetail(db, c);
    const rec = recipientsFor(db, c, detail, stage === 1 ? "remind1" : "remind2");
    const view = describeUnclosed(c, c.state, now, cfg);
    const hints: Record<string, string> = {};
    const requester = userEmail(db, detail.requesterId);
    if (requester && detail.requesterName) hints[requester] = detail.requesterName;
    if (detail.driverEmail && detail.driverName) hints[detail.driverEmail] = detail.driverName;
    targets.push({
      key, kind: c.kind, id: c.id, label: refLabel({ ref: c.ref, id: c.id }), country: c.country, organizationId: c.organizationId,
      stage, destination: detail.destination || c.destination, plannedEnd: c.plannedEnd, daysOverdue: view.daysOverdue,
      departed: c.departed,
      archiveOn: earliestArchiveDay(c, { ...c.state, notice2At: c.state.notice2At ?? now }, cfg),
      direct: rec.direct, fleet: rec.fleet, nameHints: hints,
    });
  }

  const phones = new Map<string, string>();
  if (dmEnabled && targets.length > 0) {
    const people = await (opts.hrDirectory ?? defaultHrDirectory)().catch(() => null);
    for (const p of people ?? []) {
      const digits = normalisePhone(p.phone);
      if (digits && p.email) phones.set(p.email.trim().toLowerCase(), digits);
    }
  }
  const plan = planWa(targets, {
    dmEnabled,
    phones,
    nameOf: (email, hints) => personName(db, email, hints),
    groupJidFor: (t) => resolveApprovalGroupJid({ organizationId: t.organizationId, country: t.country, env: opts.waEnv }).jid,
    baseUrl: x.baseUrl,
  });
  await executeWa({ db, targets, plan, summary, sender, dryRun, nowIso: x.nowIso, backoffMs: opts.waBackoffMs ?? 1000 });
  if (dryRun && !configured) summary.inactiveReason = "bridge_not_configured: a real run would send nothing";
  return summary;
}

async function defaultHrDirectory(): Promise<HrPerson[] | null> {
  const r = await fetchHrEmployeeDirectory();
  return r.ok && r.employees ? r.employees.map((e) => ({ email: e.email, phone: e.phone })) : null;
}

function itemRow(d: DueItem, recipients: number, outcome: ItemOutcome): UnclosedRunItem {
  return {
    kind: d.c.kind,
    id: d.c.id,
    ref: refLabel({ ref: d.c.ref, id: d.c.id }),
    country: d.c.country,
    stage: d.stage,
    daysOverdue: d.overdue,
    recipients,
    departed: d.c.departed,
    outcome,
  };
}
