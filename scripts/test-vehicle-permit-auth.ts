#!/usr/bin/env tsx
/**
 * Route-level auth, role, expired-clear, and audit-log tests for PATCH /api/vehicles/[id] B-permit edits.
 * Run: npm run test:vehicle-permit-auth
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fh-permit-auth-"));
process.env.DB_PATH = path.join(tmp, "fleet-hub.db");

type U = { id: string; email: string; role: string; name: string; department: string; organizationId: string };
const USERS: Record<string, U> = {
  driver: { id: "u-driver", email: "driver@1pwrafrica.com", role: "driver", name: "Driver One", department: "", organizationId: "1pwr_lesotho" },
  fleet: { id: "u-fleet", email: "fleet@1pwrafrica.com", role: "fleet_lead", name: "Fleet Lead", department: "Fleet", organizationId: "1pwr_lesotho" },
  admin: { id: "u-admin", email: "admin@1pwrafrica.com", role: "admin", name: "Admin User", department: "", organizationId: "1pwr_lesotho" },
};

const req = require as NodeRequire;
const authPath = req.resolve("../src/lib/server-auth");
req.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    getVerifiedFleetUser: async (r: Request) => {
      const h = r.headers.get("authorization") || "";
      return h.startsWith("Bearer ") ? USERS[h.slice(7)] ?? null : null;
    },
    // Routes guarded by requireFleetUser call verifyFleetUser.
    verifyFleetUser: async (r: Request) => {
      const h = r.headers.get("authorization") || "";
      if (!h.startsWith("Bearer ")) return { user: null, reason: "no_bearer" };
      const user = USERS[h.slice(7)] ?? null;
      return user ? { user, reason: "ok" } : { user: null, reason: "bad_token" };
    },
  },
} as unknown as NodeJS.Module;

const { NextRequest } = req("next/server") as typeof import("next/server");
const { getDb } = req("../src/lib/db") as typeof import("../src/lib/db");
const vehicleRoute = req("../src/app/api/vehicles/[id]/route") as typeof import("../src/app/api/vehicles/[id]/route");

async function main() {
  const db = getDb();
  const org = db.prepare("SELECT id FROM organizations WHERE country = 'LS' LIMIT 1").get() as { id: string };
  const vid = "veh-bpermit-auth-1";
  db.prepare(
    "INSERT INTO vehicles (id, organization_id, code, make, model, license_plate, status, asset_class, is_synthetic, b_permit_number, b_permit_expiry_date) " +
    "VALUES (?, ?, 'LS-BP01', 'Toyota', 'Hilux', 'LS-BP01', 'operational', 'bakkie', 0, '0009999', '2020-01-01')"
  ).run(vid, org.id);

  db.prepare(
    "INSERT OR IGNORE INTO users (id, email, name, role, organization_id, is_active) " +
    "VALUES ('u-fleet', 'fleet@1pwrafrica.com', 'Fleet Lead', 'fleet_lead', ?, 1)"
  ).run(org.id);

  const patch = (body: Record<string, unknown>, token?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    return vehicleRoute.PATCH(
      new NextRequest(new Request("http://localhost/api/vehicles/" + vid, { method: "PATCH", headers, body: JSON.stringify(body) })),
      { params: Promise.resolve({ id: vid }) }
    );
  };

  // 1. Unauthenticated caller -> 401
  const r401 = await patch({ bPermitExpiryDate: "2099-01-01" });
  assert.equal(r401.status, 401, "unauthenticated permit edit must return 401");
  const after401 = db.prepare("SELECT b_permit_expiry_date FROM vehicles WHERE id = ?").get(vid) as { b_permit_expiry_date: string };
  assert.equal(after401.b_permit_expiry_date, "2020-01-01");

  // 2. Regular driver -> 403
  const r403 = await patch({ bPermitNumber: "FAKE", bPermitExpiryDate: "2099-01-01" }, "driver");
  assert.equal(r403.status, 403, "non-management role permit edit must return 403");
  const after403 = db.prepare("SELECT b_permit_number, b_permit_expiry_date FROM vehicles WHERE id = ?").get(vid) as { b_permit_number: string; b_permit_expiry_date: string };
  assert.equal(after403.b_permit_number, "0009999");
  assert.equal(after403.b_permit_expiry_date, "2020-01-01");

  // 3. Admin trying to silently clear expired permit without reason -> 400
  const rClearNoReason = await patch({ bPermitExpiryDate: "" }, "admin");
  assert.equal(rClearNoReason.status, 400, "clearing expired permit without written reason must return 400");

  // 4. Admin renewing with impossible date -> 400
  const rBadDate = await patch({ bPermitExpiryDate: "2026-02-31" }, "admin");
  assert.equal(rBadDate.status, 400, "impossible calendar date must return 400");

  // 5. Admin clearing expired permit WITH written reason -> 200 + audit log
  const rClearOk = await patch({ bPermitExpiryDate: "", reason: "Permit was entered on wrong vehicle record" }, "admin");
  assert.equal(rClearOk.status, 200, "authorized clear with reason must return 200");
  const cleared = db.prepare("SELECT b_permit_expiry_date FROM vehicles WHERE id = ?").get(vid) as { b_permit_expiry_date: string | null };
  assert.equal(cleared.b_permit_expiry_date, null);

  // 6. Admin renewing permit -> 200 + audit log with before/after permit fields
  const rRenew = await patch({ bPermitNumber: "0012345", bPermitExpiryDate: "2027-12-31" }, "admin");
  assert.equal(rRenew.status, 200, "authorized permit renewal must return 200");
  const renewed = db.prepare("SELECT b_permit_number, b_permit_expiry_date FROM vehicles WHERE id = ?").get(vid) as { b_permit_number: string; b_permit_expiry_date: string };
  assert.equal(renewed.b_permit_number, "0012345");
  assert.equal(renewed.b_permit_expiry_date, "2027-12-31");

  const logs = db
    .prepare("SELECT actor_id as actor_id, before_json as before_json, after_json as after_json, reason as reason FROM record_mutation_log WHERE entity_type = 'vehicle' AND entity_id = ? ORDER BY rowid ASC")
    .all(vid) as Array<{ actor_id: string; before_json: string; after_json: string; reason: string | null }>;
  assert.equal(logs.length, 2, "both authorized permit edits must be logged in record_mutations");
  assert.equal(logs[0].actor_id, "u-admin");
  assert.equal(JSON.parse(logs[0].before_json).b_permit_expiry_date, "2020-01-01");
  assert.equal(JSON.parse(logs[0].after_json).b_permit_expiry_date, null);
  assert.equal(logs[0].reason, "Permit was entered on wrong vehicle record");
  assert.equal(JSON.parse(logs[1].after_json).b_permit_number, "0012345");
  assert.equal(JSON.parse(logs[1].after_json).b_permit_expiry_date, "2027-12-31");

  // 7. Non-management user saving ordinary edits while sending UNCHANGED permit keys -> 200
  const rSame = await patch({ notes: "tyre pressure checked", bPermitNumber: "0012345", bPermitExpiryDate: "2027-12-31" }, "driver");
  assert.equal(rSame.status, 200, "unchanged permit keys must not trigger the permit role check");
  const same = db.prepare("SELECT notes, b_permit_number FROM vehicles WHERE id = ?").get(vid) as { notes: string; b_permit_number: string };
  assert.equal(same.notes, "tyre pressure checked");
  assert.equal(same.b_permit_number, "0012345");
  const rSameSpaced = await patch({ notes: "ok", bPermitNumber: " 0012345 ", bPermitExpiryDate: "2027-12-31T00:00:00" }, "driver");
  assert.equal(rSameSpaced.status, 200, "equivalent permit values (whitespace/time suffix) are not a change");

  // 8. Non-management user actually changing a permit value -> 403, nothing written
  const rDriverChange = await patch({ bPermitExpiryDate: "2028-01-31" }, "driver");
  assert.equal(rDriverChange.status, 403, "actual permit change by non-management must return 403");
  const rAnonChange = await patch({ bPermitNumber: "0099999" });
  assert.equal(rAnonChange.status, 401, "actual permit change without sign-in must return 401");
  assert.equal((db.prepare("SELECT b_permit_expiry_date FROM vehicles WHERE id = ?").get(vid) as { b_permit_expiry_date: string }).b_permit_expiry_date, "2027-12-31");

  // 9. Clearing an expired permit with permitClearReason -> 200 and reason audited (kept alongside a status reason)
  db.prepare("UPDATE vehicles SET b_permit_expiry_date = '2020-01-01' WHERE id = ?").run(vid);
  const rNoReason = await patch({ bPermitExpiryDate: "" }, "admin");
  assert.equal(rNoReason.status, 400);
  const rClear = await patch({ bPermitExpiryDate: "", permitClearReason: "Permit lost, replacement being issued" }, "admin");
  assert.equal(rClear.status, 200, "clearing an expired permit with a reason must succeed");
  assert.equal((db.prepare("SELECT b_permit_expiry_date FROM vehicles WHERE id = ?").get(vid) as { b_permit_expiry_date: string | null }).b_permit_expiry_date, null);
  const lastLog = db.prepare("SELECT reason FROM record_mutation_log WHERE entity_type = 'vehicle' AND entity_id = ? ORDER BY rowid DESC LIMIT 1").get(vid) as { reason: string };
  assert.equal(lastLog.reason, "Permit lost, replacement being issued");

  console.log("vehicle-permit-auth: all assertions passed");
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
