#!/usr/bin/env tsx
/**
 * Auto-archive of never-closed-out trips and missions: CLI.
 *
 *   npm run unclosed:dry-run                       report only (default), against the app database
 *   npm run unclosed:dry-run -- --db /path/x.db    another database (opened read-only)
 *   npm run unclosed:run -- --apply                send reminders / archive (needs FM_SMTP_*; archiving also
 *                                                  needs FM_UNCLOSED_ARCHIVE_ENABLED=1)
 *   --print-query [--pre-migration]                print the read-only SELECT that exports the candidate rows
 *   --rows-json rows.json                          decide stages from exported rows; no database is opened
 *   --json                                         machine-readable output
 *   --now 2026-12-15T07:00:00Z                     evaluate as of another moment (dry-run only)
 *
 * Offline against a production database copy, nothing is written:
 *   npm run unclosed:dry-run -- --print-query --pre-migration > /tmp/q.sql
 *   sqlite3 -readonly -json prod.db < /tmp/q.sql > rows.json
 *   npm run unclosed:dry-run -- --rows-json rows.json
 * The report lists references, stages and days overdue by country; it never prints names, emails or phones.
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { loadUnclosedConfig } from "../src/lib/unclosed-archive";
import { candidateFromRow, loadUnclosedCandidates, unclosedCandidatesSql, type UnclosedRow, type UnclosedCandidate } from "../src/lib/unclosed-candidates";
import { formatPlanReport, planUnclosed } from "../src/lib/unclosed-plan";

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : null;
}
const flag = (name: string): boolean => process.argv.includes(name);

async function main(): Promise<void> {
  if (flag("--print-query")) {
    console.log(`${unclosedCandidatesSql({ withState: !flag("--pre-migration"), withRef: !flag("--pre-migration") })};`);
    return;
  }

  const now = arg("--now") ? new Date(String(arg("--now"))) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error("--now is not a valid date");
  const cfg = loadUnclosedConfig();
  const apply = flag("--apply") && !flag("--dry-run");
  if (apply && arg("--now")) throw new Error("--now is only allowed in dry-run");
  if (apply && arg("--rows-json")) throw new Error("--rows-json never writes; drop --apply");

  const rowsFile = arg("--rows-json");
  if (rowsFile) {
    const rows = JSON.parse(fs.readFileSync(rowsFile, "utf8")) as UnclosedRow[];
    const candidates = rows.map(candidateFromRow).filter((c): c is UnclosedCandidate => c !== null);
    report(planUnclosed(candidates, now, cfg), now, cfg.maxPerRun);
    return;
  }

  const dbPath = path.resolve(arg("--db") || process.env.DB_PATH || path.join(process.cwd(), "fleet-hub.db"));
  if (!fs.existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);

  if (!apply) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const candidates = loadUnclosedCandidates(db);
      const { runUnclosedArchive } = await import("../src/lib/unclosed-archive-job");
      const summary = await runUnclosedArchive(db, { now, dryRun: true, cfg });
      if (flag("--json")) console.log(JSON.stringify(summary, null, 2));
      else {
        report(planUnclosed(candidates, now, cfg), now, cfg.maxPerRun);
        console.log("\nDry run: nothing was sent and nothing was written.");
      }
    } finally {
      db.close();
    }
    return;
  }

  process.env.DB_PATH = dbPath;
  const [{ getDb }, { runUnclosedArchive }] = await Promise.all([
    import("../src/lib/db"),
    import("../src/lib/unclosed-archive-job"),
  ]);
  const summary = await runUnclosedArchive(getDb(), { now, dryRun: false, cfg });
  console.log(JSON.stringify(summary, null, 2));
}

function report(plan: ReturnType<typeof planUnclosed>, now: Date, maxPerRun: number): void {
  if (flag("--json")) {
    console.log(
      JSON.stringify(
        {
          evaluated: plan.evaluated,
          counts: plan.counts,
          byKind: plan.byKind,
          byCountry: plan.byCountry,
          items: plan.due.map((d) => ({ id: d.c.id, ref: d.c.ref, kind: d.c.kind, country: d.c.country, stage: d.stage, daysOverdue: d.overdue })),
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(formatPlanReport(plan, { now, maxPerRun }));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
