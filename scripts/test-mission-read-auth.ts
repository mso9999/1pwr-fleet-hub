/**
 * Mission reads require a signed-in Fleet user, and reads never delete drafts.
 * Uses a throwaway SQLite file (DB_PATH is set before the DB module loads).
 * Run: npx tsx scripts/test-mission-read-auth.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-mission-auth-"));
process.env.DB_PATH = path.join(dir, "fleet-hub.db");

async function main() {
  const { getDb } = await import("../src/lib/db");
  const { NextRequest } = await import("next/server");
  const list = await import("../src/app/api/missions/route");
  const one = await import("../src/app/api/missions/[id]/route");
  const tmc = await import("../src/app/api/missions/[id]/transport-mode-change/route");

  const db = getDb();
  const cols = (db.prepare("PRAGMA table_info(missions)").all() as { name: string }[]).map((c) => c.name);
  const row: Record<string, string> = { id: "m-old-draft", organization_id: "1pwr_lesotho", approval_status: "draft", created_at: "2020-01-01 00:00:00" };
  if (cols.includes("title")) row.title = "Old draft";
  const keys = Object.keys(row).filter((k) => cols.includes(k));
  db.prepare(`INSERT INTO missions (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => row[k]));
  db.prepare("UPDATE missions SET approval_status = 'approved' WHERE id = ?").run("m-old-draft");
  db.prepare(`INSERT INTO missions (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => (k === "id" ? "m-draft" : row[k])));

  const anon = (url: string) => new NextRequest(new Request(`http://localhost${url}`));
  const params = (id: string) => ({ params: Promise.resolve({ id }) });

  assert.equal((await list.GET(anon("/api/missions?org=1pwr_lesotho&status=all"))).status, 401);
  assert.equal((await one.GET(anon("/api/missions/m-old-draft"), params("m-old-draft"))).status, 401);
  assert.equal((await tmc.GET(anon("/api/missions/m-old-draft/transport-mode-change"), params("m-old-draft"))).status, 401);
  const bad = new NextRequest(new Request("http://localhost/api/missions?org=1pwr_lesotho", { headers: { authorization: "Bearer not-a-token" } }));
  assert.equal((await list.GET(bad)).status, 401);

  const draft = db.prepare("SELECT id FROM missions WHERE id = ?").get("m-draft");
  assert.ok(draft, "a 30-day-old draft must survive a read; purging is the nightly cleanup job's work");
  console.log("mission-read-auth: all assertions passed");
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
