/**
 * Digest email for unclosed trips and missions: one message per recipient per run.
 * Pure: text comes from the `unclosed.email` tree in src/i18n/messages.ts (EN, FR for Benin).
 */
import { messages, type Locale } from "@/i18n/messages";
import type { UnclosedKind, UnclosedStage } from "@/lib/unclosed-archive";

export type DigestStage = Exclude<UnclosedStage, "none">;

export interface DigestItem {
  stage: DigestStage;
  kind: UnclosedKind;
  /** Human-readable reference (or short id when the reference is not set). */
  label: string;
  destination: string;
  plannedEnd: Date;
  daysOverdue: number;
  departed: boolean;
  /** Earliest archive day, shown on 1st and 2nd reminders. */
  archiveOn: Date | null;
  /** Recipient receives this item as fleet management (cc), not as requester or driver. */
  ccFleet: boolean;
}

const RANK: Record<DigestStage, number> = { remind1: 1, remind2: 2, archive: 3 };

interface EmailTree {
  subjectRemind1: string;
  subjectRemind2: string;
  subjectArchive: string;
  introRemind1: string;
  introRemind2: string;
  introArchive: string;
  itemLine: string;
  todoCheckIn: string;
  todoStart: string;
  todoMission: string;
  archiveOn: string;
  vehicleOut: string;
  cc: string;
  dashboard: string;
}

function tree(locale: Locale): EmailTree {
  return (messages[locale] as unknown as { unclosed: { email: EmailTree } }).unclosed.email;
}

const ymd = (d: Date): string => d.toISOString().slice(0, 10);
const fill = (s: string, vars: Record<string, string | number>): string =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ""));

/** Country code -> email language: Benin is French, everything else English. */
export function emailLocaleFor(country: string): Locale {
  return country === "BJ" ? "fr" : "en";
}

export function digestSubject(items: readonly DigestItem[], locale: Locale): string {
  const t = tree(locale);
  const top = Math.max(...items.map((i) => RANK[i.stage]));
  return top === 3 ? t.subjectArchive : top === 2 ? t.subjectRemind2 : t.subjectRemind1;
}

function todo(item: DigestItem, t: EmailTree): string {
  if (item.kind === "mission") return t.todoMission;
  return item.departed ? t.todoCheckIn : t.todoStart;
}

export function digestText(items: readonly DigestItem[], locale: Locale, baseUrl: string): string {
  const t = tree(locale);
  const lines: string[] = [];
  const sections: Array<[DigestStage, string]> = [
    ["archive", t.introArchive],
    ["remind2", t.introRemind2],
    ["remind1", t.introRemind1],
  ];
  for (const [stage, intro] of sections) {
    const group = items.filter((i) => i.stage === stage);
    if (group.length === 0) continue;
    lines.push(intro, "");
    for (const item of group) {
      lines.push(
        `- ${fill(t.itemLine, {
          ref: item.label,
          destination: item.destination || "-",
          end: ymd(item.plannedEnd),
          days: item.daysOverdue,
        })}`,
      );
      if (stage !== "archive") {
        lines.push(`  ${todo(item, t)}`);
        if (item.archiveOn) lines.push(`  ${fill(t.archiveOn, { date: ymd(item.archiveOn) })}`);
      }
      if (item.kind === "trip" && item.departed) lines.push(`  ${t.vehicleOut}`);
      if (item.ccFleet) lines.push(`  ${t.cc}`);
    }
    lines.push("");
  }
  lines.push(fill(t.dashboard, { url: `${baseUrl.replace(/\/$/, "")}/vehicle-requests` }));
  return lines.join("\n");
}
