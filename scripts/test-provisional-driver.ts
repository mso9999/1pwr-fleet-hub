import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  evaluateDriverAssignment, provisionalDriverExpiry, provisionalDriverPrerequisites,
  provisionalLicenceBasis, type EhsDriverRow, type EhsOperatorAuthorization,
} from "../src/lib/ehs-approved-drivers";
import { isApprovedOperatorIdForCategory, issuedProvisionalDriverBlock } from "../src/lib/approved-drivers";
import { EHS_DRIVER_MEDIA_ENTITY } from "../src/lib/ehs-driver-media";

const now = new Date("2026-12-18T14:00:00Z");
const expiry = provisionalDriverExpiry(now);
assert.equal(expiry, "2027-01-17T14:00:00.000Z");
const row = {
  id: "temporary", organization_id: "1pwr_lesotho",
  licence_number: "synthetic", status: "active", license_valid_from: "2025-01-01",
  license_expiry: "2027-09-01", license_originally_issued: "2020-01-01",
  vision_result: "pass", hearing_result: "pass", reaction_result: "pass", practical_result: "pass",
  written_offroad_result: "pending", attested_at: null, updated_at: now.toISOString(), fm_app_quiz_passed_at: null,
  provisional_issued_at: now.toISOString(), provisional_expires_at: expiry,
  provisional_issued_by: "ehs-supervisor", provisional_reason: "FM quiz and sign-off pending",
} as unknown as EhsDriverRow;
const auth = {
  id: "onroad", operator_id: row.id, category_code: "fleet_vehicle_onroad", grant: "approved",
} as EhsOperatorAuthorization;
const input = { row, authorizations: [auth], licenceMediaCount: 1, referenceNow: now };
row.provisional_licence_basis = provisionalLicenceBasis(input);
assert.equal(provisionalDriverPrerequisites(input).length, 0);
assert.equal(evaluateDriverAssignment(input).approval, "provisional");
assert.equal(evaluateDriverAssignment({ ...input, referenceNow: new Date(Date.parse(expiry) - 1) }).approval, "provisional");
assert.equal(evaluateDriverAssignment({ ...input, referenceNow: new Date(expiry) }).approval, "none");
assert.equal(evaluateDriverAssignment({ ...input, referenceNow: new Date(now.getTime() - 1) }).approval, "none");
assert.equal(evaluateDriverAssignment({ ...input, category: "offroad_vehicle" }).approval, "none");
assert.equal(evaluateDriverAssignment({ ...input, category: "fleet_vehicle_onroad_heavy" }).approval, "none");
assert.equal(evaluateDriverAssignment({ ...input, licenceMediaCount: 0 }).approval, "none");
for (const override of [
  { license_valid_from: "2027-01-01" }, { license_expiry: "2026-12-17" },
  { status: "inactive" }, { practical_result: "fail" }, { reaction_result: "pending" },
  { provisional_revoked_at: now.toISOString() }, { provisional_issued_by: "" },
  { provisional_expires_at: "2028-12-18T14:00:00.000Z" },
  { provisional_completed_at: now.toISOString() },
  { license_expiry: "2027-10-01" },
] as Array<Partial<EhsDriverRow>>) {
  assert.equal(evaluateDriverAssignment({ ...input, row: { ...row, ...override } }).approval, "none");
}
assert.equal(evaluateDriverAssignment({ ...input, authorizations: [{ ...auth, grant: "trainer" }] }).approval, "none");
assert.equal(evaluateDriverAssignment({
  ...input, authorizations: [{ ...auth, transmission_scope: "automatic_only" }],
}).approval, "none", "changed transmission scope requires normal approval, not a stale temporary grant");
assert.equal(evaluateDriverAssignment({
  ...input, row: { ...row, attested_at: now.toISOString(), fm_app_quiz_passed_at: now.toISOString() },
  referenceNow: new Date(expiry),
}).approval, "full", "normal approval is not time-limited by the provisional grant");
const db = new Database(":memory:");
const fields = Object.keys(row);
db.exec(`CREATE TABLE ehs_approved_drivers (${fields.map(f => f + " TEXT").join(", ")});
 CREATE TABLE ehs_operator_authorizations (id TEXT, operator_id TEXT, category_code TEXT, "grant" TEXT);
 CREATE TABLE media_attachments (entity_type TEXT, entity_id TEXT);
 CREATE TABLE vehicles (id TEXT, asset_class TEXT);
 INSERT INTO vehicles VALUES ('light','4wd'), ('truck','cargo-truck'), ('unknown','');`);
db.prepare(`INSERT INTO ehs_approved_drivers VALUES (${fields.map(() => "?").join(", ")})`).run(...Object.values(row));
db.prepare("INSERT INTO ehs_operator_authorizations VALUES (?, ?, ?, ?)").run(auth.id, row.id, auth.category_code, auth.grant);
db.prepare("INSERT INTO media_attachments VALUES (?, ?)").run(EHS_DRIVER_MEDIA_ENTITY, row.id);
assert.equal(isApprovedOperatorIdForCategory(db, row.organization_id, row.id, auth.category_code, now), true);
assert.equal(isApprovedOperatorIdForCategory(db, "1pwr_benin", row.id, auth.category_code, now), false);
assert.equal(isApprovedOperatorIdForCategory(db, row.organization_id, row.id, "invalid", now), false);
assert.equal(issuedProvisionalDriverBlock(db, row.organization_id, row.id, { vehicleId: "light", now }), null);
assert.match(issuedProvisionalDriverBlock(db, row.organization_id, row.id, { vehicleId: "truck", now }) || "", /light on-road/);
assert.match(issuedProvisionalDriverBlock(db, row.organization_id, row.id, { vehicleId: "unknown", now }) || "", /light on-road/);
assert.match(issuedProvisionalDriverBlock(db, row.organization_id, row.id, { throughDate: "2027-01-17", now }) || "", /planned trip end/);
assert.match(issuedProvisionalDriverBlock(db, row.organization_id, row.id, { now: new Date(expiry) }) || "", /no longer valid/);
db.close();
console.log("Provisional approval tests passed (expiry boundary, scope, full transition, prerequisites, dispatch).");
