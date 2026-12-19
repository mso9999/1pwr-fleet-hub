/**
 * Which stage is due for each candidate on a given day, sorted the way the job works through them,
 * plus the counts the dry-run prints. Pure: shared by the job and the CLI (`--rows-json`).
 */
import { refLabel } from "@/lib/human-ref";
import { decideUnclosed, describeUnclosed, type UnclosedConfig, type UnclosedKind } from "@/lib/unclosed-archive";
import type { UnclosedCandidate } from "@/lib/unclosed-candidates";
import type { DigestStage } from "@/lib/unclosed-email";

export interface DueItem {
  c: UnclosedCandidate;
  stage: DigestStage;
  overdue: number;
}

export interface UnclosedPlan {
  evaluated: number;
  due: DueItem[];
  counts: Record<"remind1" | "remind2" | "archive", number>;
  byKind: Record<UnclosedKind, number>;
  byCountry: Record<string, number>;
}

const STAGE_PRIORITY: Record<DigestStage, number> = { archive: 0, remind2: 1, remind1: 2 };

/** Archive first, then 2nd reminders, then 1st; most overdue first within a stage. */
export function planUnclosed(candidates: readonly UnclosedCandidate[], now: Date, cfg: UnclosedConfig): UnclosedPlan {
  const plan: UnclosedPlan = {
    evaluated: candidates.length,
    due: [],
    counts: { remind1: 0, remind2: 0, archive: 0 },
    byKind: { trip: 0, mission: 0 },
    byCountry: {},
  };
  for (const c of candidates) {
    const stage = decideUnclosed(c, c.state, now, cfg);
    if (stage === "none") continue;
    plan.due.push({ c, stage, overdue: describeUnclosed(c, c.state, now, cfg).daysOverdue });
    plan.counts[stage] += 1;
    plan.byKind[c.kind] += 1;
    plan.byCountry[c.country] = (plan.byCountry[c.country] ?? 0) + 1;
  }
  plan.due.sort(
    (a, b) => STAGE_PRIORITY[a.stage] - STAGE_PRIORITY[b.stage] || b.overdue - a.overdue || a.c.id.localeCompare(b.c.id),
  );
  return plan;
}

/** Plain-text dry-run report: counts by stage, kind and country, then one line per item. No names or addresses. */
export function formatPlanReport(plan: UnclosedPlan, opts: { now: Date; maxPerRun: number }): string {
  const lines = [
    `Unclosed trips/missions as of ${opts.now.toISOString().slice(0, 10)}`,
    `Open items evaluated: ${plan.evaluated}; due today: ${plan.due.length} (per-run cap ${opts.maxPerRun})`,
    `By stage:   1st reminder ${plan.counts.remind1}, 2nd reminder ${plan.counts.remind2}, archive ${plan.counts.archive}`,
    `By kind:    trips ${plan.byKind.trip}, missions ${plan.byKind.mission}`,
    `By country: ${Object.entries(plan.byCountry).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`,
    "",
  ];
  plan.due.forEach((d, i) => {
    const capped = i >= opts.maxPerRun ? "  (deferred: over per-run cap)" : "";
    lines.push(
      `${refLabel({ ref: d.c.ref, id: d.c.id })}  ${d.c.kind}  ${d.c.country}  ${d.stage}  ${d.overdue} days overdue${d.c.departed ? "  departed" : ""}${capped}`,
    );
  });
  return lines.join("\n");
}
