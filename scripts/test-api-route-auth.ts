/**
 * Internal Fleet API routes refuse anonymous and invalid-token callers, and
 * the client fetch wrapper adds the bearer only to same-origin /api calls.
 * Uses a throwaway SQLite file (DB_PATH is set before the DB module loads).
 * Run: npx tsx scripts/test-api-route-auth.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-api-auth-"));
process.env.DB_PATH = path.join(dir, "fleet-hub.db");

/** [route folder under src/app/api, method] — every handler guarded by requireFleetUser. */
const GUARDED: Array<[string, "GET" | "POST" | "PATCH" | "DELETE"]> = [
  ["analytics/eol", "GET"],
  ["analytics/fleet-performance", "GET"],
  ["analytics/performance", "GET"],
  ["daily-update", "GET"],
  ["dashboard", "GET"],
  ["driver-vehicle-checks/[id]", "GET"],
  ["driver-vehicle-checks/[id]", "PATCH"],
  ["driver-vehicle-checks/[id]", "DELETE"],
  ["driver-vehicle-checks", "GET"],
  ["driver-vehicle-checks", "POST"],
  ["field-reports/[id]", "GET"],
  ["field-reports/[id]", "PATCH"],
  ["field-reports/[id]/convert", "POST"],
  ["field-reports", "GET"],
  ["field-reports", "POST"],
  ["inspections/[id]", "GET"],
  ["inspections/[id]", "PATCH"],
  ["inspections/[id]", "DELETE"],
  ["inspections", "GET"],
  ["inspections", "POST"],
  ["mechanic-activity", "GET"],
  ["organizations", "GET"],
  ["personal-vehicle-reimbursements/[id]", "GET"],
  ["personal-vehicle-reimbursements/eligibility", "GET"],
  ["personal-vehicle-reimbursements", "GET"],
  ["personal-vehicle-reimbursements", "POST"],
  ["post-deployment-checks/[id]", "GET"],
  ["post-deployment-checks", "GET"],
  ["post-deployment-checks", "POST"],
  ["reference-data", "GET"],
  ["reports/export", "GET"],
  ["scheduled-maintenance/[id]", "GET"],
  ["scheduled-maintenance/[id]", "PATCH"],
  ["scheduled-maintenance/[id]", "DELETE"],
  ["scheduled-maintenance", "GET"],
  ["scheduled-maintenance", "POST"],
  ["scheduled-maintenance/check-overdue", "POST"],
  ["sync/am-loadout", "POST"],
  ["sync/pr-cache", "POST"],
  ["sync/pr-reference", "POST"],
  ["sync/sites", "POST"],
  ["tracking-reports/generate", "POST"],
  ["tracking-reports", "GET"],
  ["triage", "GET"],
  ["trips", "GET"],
  ["trips/[id]/checkin", "PATCH"],
  ["trips/[id]/odometer-readings", "GET"],
  ["trips/eligible-for-departure", "GET"],
  ["trips/readiness", "GET"],
  ["tutorial/cleanup", "POST"],
  ["tutorial/seed", "POST"],
  ["vehicle-requests/[id]", "GET"],
  ["vehicle-requests/estimate", "POST"],
  ["vehicle-requests/pool", "GET"],
  ["vehicle-requests", "GET"],
  ["vehicles/[id]", "GET"],
  ["vehicles/[id]", "PATCH"],
  ["vehicles/[id]/tracking-reports", "GET"],
  ["vehicles/[id]/tracking-reports", "POST"],
  ["vehicles/filter-options", "GET"],
  ["vehicles/locations", "GET"],
  ["vehicles", "GET"],
  ["vehicles", "POST"],
  ["vehicles/suggest-fuel", "GET"],
  ["vehicles/tco", "GET"],
  ["work-orders/[id]/job-card", "GET"],
  ["work-orders/[id]/labor", "GET"],
  ["work-orders/[id]/labor", "POST"],
  ["work-orders/[id]/po-links", "GET"],
  ["work-orders/[id]", "GET"],
  ["work-orders/[id]", "PATCH"],
  ["work-orders/[id]/updates", "GET"],
  ["work-orders/[id]/updates", "POST"],
  ["work-orders", "GET"],
  ["work-orders", "POST"],
];

type Handler = (req: unknown, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function main() {
  const { getDb } = await import("../src/lib/db");
  const { NextRequest } = await import("next/server");
  const { withFleetBearer, isFleetApiUrl } = await import("../src/lib/fetch-bearer");
  const db = getDb();

  const tables = ["vehicles", "work_orders", "inspections", "field_reports", "scheduled_maintenance"];
  const counts = () =>
    tables.map((t) => {
      try {
        return (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c;
      } catch {
        return -1;
      }
    });
  const before = counts();

  const make = (route: string, method: string, headers: Record<string, string> = {}) => {
    const url = `http://localhost/api/${route.replace(/\[id\]/g, "x1")}?org=1pwr_lesotho`;
    const init: RequestInit = { method, headers: { "content-type": "application/json", ...headers } };
    if (method !== "GET" && method !== "DELETE") init.body = JSON.stringify({ organizationId: "1pwr_lesotho", code: "ANON" });
    return new NextRequest(new Request(url, init));
  };
  const ctx = { params: Promise.resolve({ id: "x1" }) };

  for (const [route, method] of GUARDED) {
    const mod = (await import(`../src/app/api/${route}/route`)) as Record<string, Handler>;
    assert.equal(typeof mod[method], "function", `${method} ${route} missing`);
    const anon = await mod[method](make(route, method), ctx);
    assert.equal(anon.status, 401, `${method} /api/${route} without a token must be 401 (got ${anon.status})`);
    const bad = await mod[method](make(route, method, { authorization: "Bearer not-a-token" }), ctx);
    assert.equal(bad.status, 401, `${method} /api/${route} with an invalid token must be 401 (got ${bad.status})`);
  }
  assert.deepEqual(counts(), before, "anonymous calls must not write rows");

  // Client wrapper: same-origin /api only, never overrides an existing header.
  const origin = "https://fm.1pwrafrica.com";
  assert.equal(isFleetApiUrl("/api/vehicles", origin), true);
  assert.equal(isFleetApiUrl(`${origin}/api/vehicles?x=1`, origin), true);
  assert.equal(isFleetApiUrl("/vehicles", origin), false);
  assert.equal(isFleetApiUrl("https://hr.1pwrafrica.com/api/employees", origin), false);
  const [, added] = withFleetBearer(["/api/vehicles", { method: "GET" }], origin, "tok");
  assert.equal(new Headers(added?.headers).get("authorization"), "Bearer tok");
  const [, kept] = withFleetBearer(["/api/x", { headers: { Authorization: "Bearer mine" } }], origin, "tok");
  assert.equal(new Headers(kept?.headers).get("authorization"), "Bearer mine");
  const [, cross] = withFleetBearer(["https://ugp.1pwrafrica.com/api/cc/config", undefined], origin, "tok");
  assert.equal(cross, undefined, "token must not be sent cross-origin");
  const [, none] = withFleetBearer(["/api/vehicles", undefined], origin, null);
  assert.equal(none, undefined);
  const [, json] = withFleetBearer(["/api/x", { headers: { "Content-Type": "application/json" } }], origin, "tok");
  assert.equal(new Headers(json?.headers).get("content-type"), "application/json");

  // Installed wrapper (simulated window): token added to /api only, at call time.
  const seen: Array<{ url: string; auth: string | null }> = [];
  const fakeWindow = {
    location: { origin },
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return new Response("{}");
    },
  };
  (globalThis as unknown as { window: unknown }).window = fakeWindow;
  const { installFleetApiBearer } = await import("../src/lib/fetch-bearer");
  let current: string | null = null;
  installFleetApiBearer(async () => current);
  await fakeWindow.fetch("/api/vehicles");
  current = "tok-2";
  await fakeWindow.fetch("/api/vehicles", { method: "POST", body: "{}" });
  await fakeWindow.fetch("https://ugp.1pwrafrica.com/api/cc/config/LS");
  await fakeWindow.fetch("/_next/static/x.js");
  assert.deepEqual(
    seen.map((s) => s.auth),
    [null, "Bearer tok-2", null, null],
    "signed-out call sends no token; signed-in /api gets the current token; others none"
  );

  console.log(`api-route-auth: ${GUARDED.length} handlers refuse anonymous and invalid tokens; wrapper checks passed`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
