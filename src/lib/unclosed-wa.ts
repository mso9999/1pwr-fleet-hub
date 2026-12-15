/**
 * WhatsApp reminders for unclosed trips/missions, sent alongside the email reminders.
 *
 * Failure rules (see docs/UNCLOSED_ARCHIVE.md):
 *  - WA is best effort. A WA failure or skip never blocks the email and never blocks a stage
 *    advance; WA success alone never advances a stage. Only a delivered email does that.
 *  - Per item and stage (1 = 1st reminder, 2 = 2nd reminder) the WA is sent at most once: after a
 *    delivery `unclosed_wa{N}_at` is set and it is never sent again. A failed run (2 in-call
 *    attempts, short backoff) counts one try in `unclosed_wa{N}_tries`; later runs retry while that
 *    stage is the current one, up to WA_MAX_TRIES tries. Skips (no group, bridge dry-run) are not tries.
 *  - An item counts as delivered when at least one of its messages (DM or group post) was sent.
 *  - Audit entries and the run summary hold counts and references only, never phone numbers or names.
 */
import type Database from "better-sqlite3";
import { recordMutation } from "@/lib/record-mutation-log";
import { resolveApprovalGroupJid } from "@/lib/wa-approval-routing";
import { postToBridge, waBridgeConfig } from "@/lib/wa-bridge";
import { emailLocaleFor } from "@/lib/unclosed-email";
import { SYSTEM_ACTOR } from "@/lib/unclosed-actions";
import type { UnclosedKind } from "@/lib/unclosed-archive";
import type { Locale } from "@/i18n/messages";

export const WA_MAX_TRIES = 3;
export const WA_IN_CALL_ATTEMPTS = 2;

export type WaStage = 1 | 2;
export interface WaSendResult { ok: boolean; error?: string; skipped?: string }
export type WaSender = (jid: string, text: string) => Promise<WaSendResult>;
export interface HrPerson { email: string; phone: string | null }

export const unclosedWaEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.FM_UNCLOSED_WA_ENABLED === "1";
/** 1:1 messages are off until the bridge is confirmed to deliver to <digits>@s.whatsapp.net. */
export const unclosedWaDmEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.FM_UNCLOSED_WA_DM_ENABLED === "1";

/** Digits only (E.164 without +), or null when the number is not clearly international. */
export function normalisePhone(raw: string | null | undefined): string | null {
  let d = String(raw ?? "").replace(/[^\d]/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0") || d.length < 10 || d.length > 15) return null;
  return d;
}

export function bridgeSender(): WaSender | null {
  const cfg = waBridgeConfig();
  if (!cfg) return null;
  return async (jid, text) => (process.env.WA_BRIDGE_DRY_RUN === "1" ? { ok: true, skipped: "bridge-dry-run" } : postToBridge(cfg, jid, text));
}

async function sendWithRetry(sender: WaSender, jid: string, text: string, backoffMs: number): Promise<WaSendResult> {
  let last: WaSendResult = { ok: false };
  for (let attempt = 1; attempt <= WA_IN_CALL_ATTEMPTS; attempt++) {
    try {
      last = await sender(jid, text);
    } catch {
      last = { ok: false, error: "send threw" };
    }
    if (last.ok || last.skipped) return last;
    if (attempt < WA_IN_CALL_ATTEMPTS && backoffMs > 0) await new Promise((r) => setTimeout(r, backoffMs * attempt));
  }
  return last;
}

export interface WaTarget {
  key: string;
  kind: UnclosedKind;
  id: string;
  label: string;
  country: string;
  organizationId: string;
  stage: WaStage;
  destination: string;
  plannedEnd: Date;
  daysOverdue: number;
  departed: boolean;
  archiveOn: Date | null;
  /** Requester, creator, driver emails. */
  direct: string[];
  /** Fleet leads (2nd reminder only). */
  fleet: string[];
  /** email -> display name known from the item (requester, driver). */
  nameHints: Record<string, string>;
}

interface Strings {
  head1: string; head2: string; line: string; todoCheckIn: string; todoStart: string; todoMission: string;
  archive: string; forWho: string; fleetWho: string; link: string;
}
const EN: Strings = {
  head1: "Fleet Hub reminder: these trips/missions are past their planned end and not closed out.",
  head2: "Fleet Hub 2nd reminder: close these out before they are archived. Fleet management is copied.",
  line: "- {ref} to {dest}: planned end {end}, {days} days overdue",
  todoCheckIn: "To do: check in the trip on Trips.",
  todoStart: "To do: start or cancel (did not travel) the trip on Trips.",
  todoMission: "To do: create the trip if still needed.",
  archive: "Archive date: on or after {date}",
  forWho: "For: {names}",
  fleetWho: "fleet management",
  link: "Dashboard: {url}",
};
const FR: Strings = {
  head1: "Rappel Fleet Hub : ces trajets/missions ont dépassé leur fin prévue sans être clôturés.",
  head2: "2e rappel Fleet Hub : à clôturer avant archivage. La direction de la flotte est en copie.",
  line: "- {ref} vers {dest} : fin prévue {end}, {days} jours de retard",
  todoCheckIn: "À faire : enregistrer le retour du trajet dans Trajets.",
  todoStart: "À faire : démarrer ou annuler (non effectué) le trajet dans Trajets.",
  todoMission: "À faire : créer le trajet si nécessaire.",
  archive: "Date d’archivage : à partir du {date}",
  forWho: "Pour : {names}",
  fleetWho: "direction de la flotte",
  link: "Tableau des demandes : {url}",
};
const fill = (s: string, v: Record<string, string | number>): string => s.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ""));
const ymd = (d: Date): string => d.toISOString().slice(0, 10);

interface TextItem { t: WaTarget; names?: string[] }

export function waText(items: readonly TextItem[], locale: Locale, baseUrl: string): string {
  const s = locale === "fr" ? FR : EN;
  const out: string[] = [];
  for (const stage of [2, 1] as const) {
    const group = items.filter((i) => i.t.stage === stage);
    if (group.length === 0) continue;
    out.push(stage === 2 ? s.head2 : s.head1);
    for (const { t, names } of group) {
      out.push(fill(s.line, { ref: t.label, dest: t.destination || "-", end: ymd(t.plannedEnd), days: t.daysOverdue }));
      out.push(`  ${t.kind === "mission" ? s.todoMission : t.departed ? s.todoCheckIn : s.todoStart}`);
      if (t.archiveOn) out.push(`  ${fill(s.archive, { date: ymd(t.archiveOn) })}`);
      if (names) {
        const who = [...names, ...(stage === 2 ? [s.fleetWho] : [])];
        if (who.length) out.push(`  ${fill(s.forWho, { names: who.join(", ") })}`);
      }
    }
    out.push("");
  }
  out.push(fill(s.link, { url: `${baseUrl.replace(/\/$/, "")}/vehicle-requests` }));
  return out.join("\n");
}

export interface WaMessage {
  channel: "dm" | "group";
  jid: string;
  country: string;
  locale: Locale;
  text: string;
  keys: string[];
}

export interface WaPlan {
  messages: WaMessage[];
  /** Targets with nothing to send, and why. */
  skipped: Map<string, "no_group" | "no_recipients">;
  /** Per target: how many DM recipients and whether it is in a group post (counts only). */
  reach: Map<string, { dm: number; group: boolean }>;
}

export interface PlanDeps {
  dmEnabled: boolean;
  /** email -> digits, only used when dmEnabled. */
  phones: Map<string, string>;
  nameOf: (email: string, hints: Record<string, string>) => string;
  groupJidFor: (t: WaTarget) => string | null;
  baseUrl: string;
}

export function planWa(targets: readonly WaTarget[], deps: PlanDeps): WaPlan {
  const plan: WaPlan = { messages: [], skipped: new Map(), reach: new Map() };
  const dm = new Map<string, { jid: string; country: string; locale: Locale; items: WaTarget[] }>();
  const group = new Map<string, { jid: string; country: string; locale: Locale; items: Array<{ t: WaTarget; names: string[] }> }>();

  for (const t of targets) {
    const locale = emailLocaleFor(t.country);
    const reach = { dm: 0, group: false };
    const named: string[] = [];
    for (const email of [...t.direct, ...(t.stage === 2 ? t.fleet.filter((f) => !t.direct.includes(f)) : [])]) {
      const digits = deps.dmEnabled ? deps.phones.get(email) : undefined;
      const isFleet = !t.direct.includes(email);
      if (digits) {
        const k = `${digits}|${locale}`;
        const g = dm.get(k) ?? { jid: `${digits}@s.whatsapp.net`, country: t.country, locale, items: [] };
        if (!g.items.includes(t)) g.items.push(t);
        dm.set(k, g);
        reach.dm += 1;
      } else if (!isFleet) {
        named.push(deps.nameOf(email, t.nameHints));
      }
    }
    // Group post: everybody without a usable phone is named. A 2nd reminder always goes to the group
    // (fleet management reads it there); a 1st reminder only when somebody needs naming.
    if (named.length > 0 || (t.stage === 2 && reach.dm === 0)) {
      const jid = deps.groupJidFor(t);
      if (jid) {
        const k = `${jid}|${locale}`;
        const g = group.get(k) ?? { jid, country: t.country, locale, items: [] };
        g.items.push({ t, names: [...new Set(named)] });
        group.set(k, g);
        reach.group = true;
      } else if (reach.dm === 0) {
        plan.skipped.set(t.key, "no_group");
      }
    }
    if (reach.dm === 0 && !reach.group && !plan.skipped.has(t.key)) plan.skipped.set(t.key, "no_recipients");
    plan.reach.set(t.key, reach);
  }
  for (const g of dm.values()) {
    plan.messages.push({ channel: "dm", jid: g.jid, country: g.country, locale: g.locale, text: waText(g.items.map((t) => ({ t })), g.locale, deps.baseUrl), keys: g.items.map((t) => t.key) });
  }
  for (const g of group.values()) {
    plan.messages.push({ channel: "group", jid: g.jid, country: g.country, locale: g.locale, text: waText(g.items, g.locale, deps.baseUrl), keys: g.items.map((i) => i.t.key) });
  }
  return plan;
}

export type WaItemOutcome = "would_send" | "sent" | "failed" | "skipped_no_group" | "skipped_no_recipients" | "skipped_bridge_dry_run";

export interface WaSummary {
  enabled: boolean;
  dmEnabled: boolean;
  bridgeConfigured: boolean;
  /** Why nothing was (or would be) sent at all. */
  inactiveReason?: string;
  dmMessages: number;
  groupPosts: number;
  sent: number;
  failed: number;
  skipped: number;
  /** Items whose WA was already delivered, or that used all tries: not touched again. */
  alreadyDone: number;
  maxAttempts: number;
  /** country -> stage -> counts and references (no names, no numbers). */
  byCountry: Record<string, Record<"remind1" | "remind2", { dmItems: number; groupItems: number; refs: string[] }>>;
  items: Array<{ ref: string; country: string; stage: "remind1" | "remind2"; outcome: WaItemOutcome }>;
}

export function emptyWaSummary(init: Pick<WaSummary, "enabled" | "dmEnabled" | "bridgeConfigured"> & { inactiveReason?: string }): WaSummary {
  return { ...init, dmMessages: 0, groupPosts: 0, sent: 0, failed: 0, skipped: 0, alreadyDone: 0, maxAttempts: 0, byCountry: {}, items: [] };
}

const stageName = (s: WaStage): "remind1" | "remind2" => (s === 1 ? "remind1" : "remind2");
const TABLE: Record<UnclosedKind, "trips" | "missions"> = { trip: "trips", mission: "missions" };

export interface WaRunInput {
  db: Database.Database;
  targets: WaTarget[];
  plan: WaPlan;
  summary: WaSummary;
  sender: WaSender | null;
  dryRun: boolean;
  nowIso: string;
  backoffMs: number;
}

function tally(s: WaSummary, t: WaTarget, reach: { dm: number; group: boolean }): void {
  const c = (s.byCountry[t.country] ??= { remind1: { dmItems: 0, groupItems: 0, refs: [] }, remind2: { dmItems: 0, groupItems: 0, refs: [] } });
  const cell = c[stageName(t.stage)];
  cell.dmItems += reach.dm > 0 ? 1 : 0;
  cell.groupItems += reach.group ? 1 : 0;
  if (reach.dm > 0 || reach.group) cell.refs.push(t.label);
}

/** Sends the planned messages (or only reports them on a dry run), updates per-item state, writes audit entries. */
export async function executeWa(input: WaRunInput): Promise<void> {
  const { db, targets, plan, summary, dryRun, nowIso } = input;
  for (const t of targets) tally(summary, t, plan.reach.get(t.key)!);
  summary.dmMessages = plan.messages.filter((m) => m.channel === "dm").length;
  summary.groupPosts = plan.messages.filter((m) => m.channel === "group").length;

  const okKeys = new Set<string>();
  const attempted = new Set<string>();
  const bridgeDry = new Set<string>();
  const sentBy = new Map<string, { dm: number; group: number; failed: number }>();
  if (!dryRun) {
    for (const m of plan.messages) {
      if (!input.sender) break;
      const res = await sendWithRetry(input.sender, m.jid, m.text, input.backoffMs);
      for (const key of m.keys) {
        const c = sentBy.get(key) ?? { dm: 0, group: 0, failed: 0 };
        if (res.skipped) bridgeDry.add(key);
        else {
          attempted.add(key);
          if (res.ok) {
            okKeys.add(key);
            c[m.channel] += 1;
          } else c.failed += 1;
        }
        sentBy.set(key, c);
      }
      if (!res.ok && !res.skipped) console.warn(`[unclosed-wa] ${m.channel} post to ${m.country} failed after ${WA_IN_CALL_ATTEMPTS} attempts`);
    }
  }

  for (const t of targets) {
    const reach = plan.reach.get(t.key)!;
    const skippedWhy = plan.skipped.get(t.key);
    let outcome: WaItemOutcome;
    if (dryRun) outcome = skippedWhy ? (`skipped_${skippedWhy}` as WaItemOutcome) : "would_send";
    else if (skippedWhy) outcome = `skipped_${skippedWhy}` as WaItemOutcome;
    else if (okKeys.has(t.key)) outcome = "sent";
    else if (attempted.has(t.key)) outcome = "failed";
    else outcome = "skipped_bridge_dry_run";

    summary.items.push({ ref: t.label, country: t.country, stage: stageName(t.stage), outcome });
    if (outcome === "sent") summary.sent += 1;
    else if (outcome === "failed") summary.failed += 1;
    else if (outcome.startsWith("skipped")) summary.skipped += 1;
    if (dryRun) continue;

    const table = TABLE[t.kind];
    const atCol = `unclosed_wa${t.stage}_at`;
    const triesCol = `unclosed_wa${t.stage}_tries`;
    if (outcome === "sent") db.prepare(`UPDATE ${table} SET ${atCol} = ?, ${triesCol} = ${triesCol} + 1 WHERE id = ?`).run(nowIso, t.id);
    else if (outcome === "failed") db.prepare(`UPDATE ${table} SET ${triesCol} = ${triesCol} + 1 WHERE id = ?`).run(t.id);
    const tries = (db.prepare(`SELECT ${triesCol} AS n FROM ${table} WHERE id = ?`).get(t.id) as { n: number } | undefined)?.n ?? 0;
    const c = sentBy.get(t.key) ?? { dm: 0, group: 0, failed: 0 };
    if (outcome === "failed" && tries >= WA_MAX_TRIES) summary.maxAttempts += 1;
    const org = (db.prepare(`SELECT organization_id AS o FROM ${table} WHERE id = ?`).get(t.id) as { o?: string } | undefined)?.o ?? "";
    recordMutation(db, {
      entityType: t.kind,
      entityId: t.id,
      organizationId: org,
      action: "unclosed_wa",
      actor: SYSTEM_ACTOR,
      reason: `unclosed_remind${t.stage}_wa_${outcome}`,
      after: {
        channel: "whatsapp",
        stage: stageName(t.stage),
        mode: reach.dm > 0 && reach.group ? "dm+group" : reach.dm > 0 ? "dm" : reach.group ? "group" : "none",
        outcome: outcome.startsWith("skipped") ? "skipped" : outcome,
        ...(outcome.startsWith("skipped") ? { reason: outcome.slice("skipped_".length) } : {}),
        dmSent: c.dm,
        groupSent: c.group,
        messagesFailed: c.failed,
        tries,
        final: outcome === "failed" && tries >= WA_MAX_TRIES,
        at: nowIso,
      },
    });
  }
}
