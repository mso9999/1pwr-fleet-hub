/**
 * Lesotho B permit: status helper, checkout readiness gate and departing-checklist panel.
 * Regression case: permit valid until 2026-12-16, checked on 2026-12-18 (expired).
 * Run: npx tsx scripts/test-vehicle-permit.tsx
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-permit-"));
process.env.DB_PATH = path.join(dir, "test.db");

async function main() {
  const { bPermitStatus, parsePermitExpiryInput, parsePermitNumberInput } = await import("../src/lib/vehicle-permit");
  const { VehicleDocumentsPanel } = await import("../src/components/VehicleDocumentsPanel");
  const { getDb } = await import("../src/lib/db");
  const { evaluateTripReadiness } = await import("../src/lib/trip-readiness");

  // ── status helper ──
  assert.equal(bPermitStatus("2026-12-18", "2026-12-16").state, "expired");
  assert.equal(bPermitStatus("2026-12-16", "2026-12-16").state, "expires_within_30", "valid through its Valid Until day");
  assert.equal(bPermitStatus("2026-12-10", "2026-12-16", "2026-12-17").state, "lapses_during_trip");
  assert.equal(bPermitStatus("2026-10-01", "2026-12-16", "2026-10-03").state, "valid");
  assert.equal(bPermitStatus("2026-12-18", "").state, "not_on_file");
  assert.equal(bPermitStatus("2026-12-18", null).state, "not_on_file");
  assert.equal(parsePermitExpiryInput(" 2026-12-16 "), "2026-12-16");
  assert.equal(parsePermitExpiryInput(""), null);
  assert.throws(() => parsePermitExpiryInput("16-12-2026"));
  assert.throws(() => parsePermitExpiryInput("2026-02-31"));
  assert.throws(() => parsePermitExpiryInput("2026-02-29"));
  assert.equal(parsePermitExpiryInput("2028-02-29"), "2028-02-29");
  assert.equal(parsePermitNumberInput(" 0001234 "), "0001234");
  assert.throws(() => parsePermitNumberInput("x".repeat(41)));

  // ── readiness gate (scratch DB, seeded orgs) ──
  const db = getDb();
  const orgs = db.prepare("SELECT id, country FROM organizations").all() as Array<{ id: string; country: string }>;
  const LS = orgs.find((o) => o.country === "LS")!.id;
  const ZM = orgs.find((o) => o.country === "ZM")!.id;
  const add = db.prepare(
    `INSERT INTO vehicles (id, organization_id, code, make, model, license_plate, status, asset_class, is_synthetic, b_permit_number, b_permit_expiry_date)
     VALUES (?, ?, ?, 'Nissan', 'Hardbody', ?, 'operational', 'bakkie', 0, ?, ?)`
  );
  add.run("v_expired", LS, "LS-T001", "LS-T001", "0001234", "2026-12-16");
  add.run("v_lapses", LS, "LS2", "LS2", "1", "2026-12-20");
  add.run("v_valid", LS, "LS3", "LS3", "2", "2027-06-30");
  add.run("v_none", LS, "LS4", "LS4", "", null);
  add.run("v_zm", ZM, "ZM1", "ZM1", "", null);

  const gate = (vehicleId: string, org: string, end?: string) =>
    evaluateTripReadiness(db, {
      organizationId: org, vehicleId, missionProfile: "local", skipDriverChecklist: true,
      checkDate: "2026-12-18", referenceNow: new Date("2026-12-18T06:00:00Z"), missionCalendarEndDay: end,
    }).gates.filter((g) => g.id.startsWith("b_permit"));

  const expired = gate("v_expired", LS, "2026-12-18");
  assert.deepEqual(expired.map((g) => [g.id, g.status]), [["b_permit_expired", "blocked"]]);
  assert.match(expired[0].detail, /0001234.*expired on 2026-12-16/);
  assert.deepEqual(gate("v_lapses", LS, "2026-12-22").map((g) => [g.id, g.status]), [["b_permit", "blocked"]]);
  assert.deepEqual(gate("v_valid", LS, "2026-12-22").map((g) => [g.id, g.status]), [["b_permit", "satisfied"]]);
  const none = gate("v_none", LS);
  assert.deepEqual(none.map((g) => [g.id, g.status]), [["b_permit", "satisfied"]], "not on file warns, does not block yet");
  assert.match(none[0].detail, /No B permit on file/);
  assert.deepEqual(gate("v_zm", ZM), [], "no B permit gate outside Lesotho unless one is recorded");

  // ── departing checklist panel ──
  const html = (v: Record<string, unknown>, end?: string) =>
    renderToStaticMarkup(React.createElement(VehicleDocumentsPanel, { vehicle: v as never, todayYmd: "2026-12-18", tripEndYmd: end }));
  const incident = html({ code: "LS-T001", owner_country: "LS", b_permit_number: "0001234", b_permit_expiry_date: "2026-12-16" }, "2026-12-18");
  assert.match(incident, /Do not depart: the B permit expired on 2026-12-16/);
  assert.match(incident, /B permit No\. 0001234/);
  assert.match(incident, /data-doc-tone="red"/);
  const missing = html({ code: "LS4", owner_country: "LS" });
  assert.match(missing, /NOT ON FILE/);
  assert.doesNotMatch(missing, /Do not depart/);
  const ok = html({ code: "LS3", owner_country: "LS", b_permit_expiry_date: "2027-06-30", registration_disc_expiry_date: "2027-03-01" }, "2026-12-20");
  assert.equal((ok.match(/data-doc-tone="green"/g) || []).length, 2);
  assert.doesNotMatch(html({ code: "ZM1", owner_country: "ZM" }), /B permit/);
  assert.equal(renderToStaticMarkup(React.createElement(VehicleDocumentsPanel, { vehicle: null, todayYmd: "2026-12-18" })), "");

  console.log("vehicle-permit: all assertions passed");
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
