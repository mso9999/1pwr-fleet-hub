/**
 * Daily pass over trips and missions that were never closed out after their planned end:
 * 1st reminder, 2nd reminder, then archive (status `archived_unclosed`, never deleted).
 * The stage for each item comes from decideUnclosed (src/lib/unclosed-archive.ts), the same
 * pure function the Needs close-out tile reads.
 *
 * Safety rules:
 *  - a reminder counts only when sendMail returned ok for at least one recipient. WhatsApp group
 *    posts are sent alongside email but never count as delivered on their own, and a WhatsApp
 *    result with skipped (e.g. WA_BRIDGE_DRY_RUN=1) is never counted as sent;
 *  - without a mail channel nothing is recorded as sent and nothing is ever archived;
 *  - archiving also needs FM_UNCLOSED_ARCHIVE_ENABLED=1 (default off: the job only reminds);
 *  - dryRun reads only: no email, no database write.
 */
import type Database from "better-sqlite3";
import { mailerConfigured, sendMail, type MailMessage, type MailResult } from "@/lib/mailer";
import { resolveApprovalGroupJid } from "@/lib/wa-approval-routing";
import { refLabel } from "@/lib/human-ref";
import {
  describeUnclosed,
  earliestArchiveDay,
  loadUnclosedConfig,
  unclosedArchiveEnabled,
  unclosedWhatsappEnabled,
  type UnclosedConfig,
  type UnclosedKind,
  type UnclosedStage,
} from "@/lib/unclosed-archive";
import { loadItemDetail, loadUnclosedCandidates, type UnclosedCandidate, type UnclosedItemDetail } from "@/lib/unclosed-candidates";
import { planUnclosed, type DueItem } from "@/lib/unclosed-plan";
import { archiveUnclosed, recordReminder, stampFirstNotice } from "@/lib/unclosed-actions";
import { digestSubject, digestText, emailLocaleFor, type DigestItem, type DigestStage } from "@/lib/unclosed-email";
import type { Locale } from "@/i18n/messages";

export type SendMailFn = (message: MailMessage) => Promise<MailResult>;

export interface WhatsAppDigestMessage {
  organizationId: string;
  country: string;
  text: string;
}

export type WhatsAppSendResult = { ok: true; skipped?: string } | { ok: false; error?: string; skipped?: string };
export type SendWhatsAppFn = (message: WhatsAppDigestMessage) => Promise<WhatsAppSendResult>;

export function whatsappBridgeConfigured(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): boolean {
  return Boolean((env.WA_BRIDGE_URL || "").trim() && (env.WA_BRIDGE_SECRET || "").trim());
}

export async function sendUnclosedWhatsApp(message: WhatsAppDigestMessage): Promise<WhatsAppSendResult> {
  const url = (process.env.WA_BRIDGE_URL || "").replace(/\/$/, "");
  const secret = process.env.WA_BRIDGE_SECRET || "";
  if (!url || !secret) return { ok: false, skipped: "WA_BRIDGE_URL/SECRET not configured" };
  const { jid, reason } = resolveApprovalGroupJid({
    organizationId: message.organizationId,
    country: message.country,
  });
  if (!jid) return { ok: false, skipped: reason || "no WhatsApp group configured" };
  if (process.env.WA_BRIDGE_DRY_RUN === "1") {
    return { ok: true, skipped: "dry-run" };
  }
  try {
    const res = await fetch(`${url}/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bridge-Secret": secret },
      body: JSON.stringify({ jid, text: message.text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 120);
      return { ok: false, error: `bridge ${res.status}: ${body}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface UnclosedRunOptions {
  now?: Date;
  dryRun?: boolean;
  sendMail?: SendMailFn;
  sendWhatsApp?: SendWhatsAppFn;
  cfg?: UnclosedConfig;
  /** Overrides FM_UNCLOSED_ARCHIVE_ENABLED (tests). */
  archiveEnabled?: boolean;
  /** Overrides FM_UNCLOSED_WA_ENABLED (tests). Default: enabled. */
  whatsappEnabled?: boolean;
  /** Overrides the mail-channel check (tests that inject sendMail are treated as configured). */
  baseUrl?: string;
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
  whatsappEnabled: boolean;
  whatsappAvailable: boolean;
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
  whatsappSent: number;
  whatsappFailures: number;
  deferredMaxPerRun: number;
  items: UnclosedRunItem[];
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
  const whatsappEnabled = opts.whatsappEnabled ?? unclosedWhatsappEnabled();
  const mail: SendMailFn = opts.sendMail ?? sendMail;
  const mailAvailable = opts.sendMail ? true : mailerConfigured();
  const wa: SendWhatsAppFn = opts.sendWhatsApp ?? sendUnclosedWhatsApp;
  const whatsappAvailable = whatsappEnabled && (opts.sendWhatsApp ? true : whatsappBridgeConfigured());
  const baseUrl = opts.baseUrl || process.env.FLEET_PUBLIC_BASE_URL || "https://fm.1pwrafrica.com";

  const summary: UnclosedRunSummary = {
    dryRun,
    ranAt: nowIso,
    archiveEnabled,
    mailAvailable,
    whatsappEnabled,
    whatsappAvailable,
    evaluated: 0,
    due: { remind1: 0, remind2: 0, archive: 0 },
    dueByKind: { trip: 0, mission: 0 },
    dueByCountry: {},
    remindersDelivered: 0,
    remindersNotDelivered: 0,
    archived: 0,
    emailsSent: 0,
    emailFailures: 0,
    whatsappSent: 0,
    whatsappFailures: 0,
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

  // Archive needs the feature switch and a working mail channel (only email delivery advances reminders);
  // otherwise it is a no-op.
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
      console.warn(`[unclosed-archive] neither mail (FM_SMTP_*) nor WhatsApp (WA_BRIDGE_*) configured: ${sendable.length} reminder(s) not delivered; nothing recorded as sent, nothing archived`);
    }
  } else {
    // One email digest per person (and language) per run, plus one WhatsApp digest per org/country per run.
    interface Group { email: string; locale: Locale; items: Array<{ w: Work; digest: DigestItem }> }
    interface WaGroup { organizationId: string; country: string; locale: Locale; items: Array<{ w: Work; digest: DigestItem }> }
    const groups = new Map<string, Group>();
    const waGroups = new Map<string, WaGroup>();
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
      if (mailAvailable) {
        const add = (email: string, ccFleet: boolean) => {
          const key = `${email}|${locale}`;
          const g = groups.get(key) ?? { email, locale, items: [] };
          g.items.push({ w, digest: { ...base, ccFleet } });
          groups.set(key, g);
        };
        for (const e of w.recipients.direct) add(e, false);
        for (const e of w.recipients.fleet) add(e, true);
      }
      if (whatsappAvailable) {
        const waKey = `${w.due.c.organizationId}|${w.due.c.country}|${locale}`;
        const wg = waGroups.get(waKey) ?? {
          organizationId: w.due.c.organizationId,
          country: w.due.c.country,
          locale,
          items: [],
        };
        wg.items.push({ w, digest: { ...base, ccFleet: false } });
        waGroups.set(waKey, wg);
      }
    }
    const reached = new Map<Work, number>();
    if (mailAvailable) {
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
    }
    if (whatsappAvailable) {
      for (const wg of waGroups.values()) {
        const digests = wg.items.map((i) => i.digest);
        const subject = digestSubject(digests, wg.locale);
        const body = digestText(digests, wg.locale, baseUrl);
        const result = await wa({
          organizationId: wg.organizationId,
          country: wg.country,
          text: `*${subject}*

${body}`,
        });
        // WhatsApp is an extra channel next to email: it never marks a reminder delivered by itself,
        // and a skipped result (dry-run bridge) is not a real send.
        if (result.ok && !result.skipped) {
          summary.whatsappSent += 1;
        } else if (!result.ok) {
          summary.whatsappFailures += 1;
        }
      }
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
  return summary;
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
