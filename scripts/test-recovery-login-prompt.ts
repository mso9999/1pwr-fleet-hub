import assert from "node:assert/strict";
import { buildRecoveryLoginPrompt, ownsFleetTriage } from "../src/lib/recovery-login-prompt";
import type { RecoveryGapAction } from "../src/lib/recovery-gap-links";

assert.equal(ownsFleetTriage("fleet_lead", false, true), true);
assert.equal(ownsFleetTriage("manager", true, false), true);
assert.equal(ownsFleetTriage("manager", false, false), false);
assert.equal(ownsFleetTriage("driver", true, false), false);
assert.equal(ownsFleetTriage("superadmin", true, true), false);
assert.equal(buildRecoveryLoginPrompt([], null), null);
const prior: RecoveryGapAction = { kind: "purchaseRequest", prNumber: "PR123", label: "Open PR123" };
const wo: RecoveryGapAction = { kind: "createWorkOrder", vehicleId: "b", label: "Create work order" };
const rows = [
  { id: "a", code: "A", estimate: 200, gapActions: {} },
  { id: "b", code: "B", estimate: null, gapActions: { Diagnosis: [wo], Parts: [wo] } },
  { id: "c", code: "C", estimate: null, gapActions: { Price: [prior] } },
] as Parameters<typeof buildRecoveryLoginPrompt>[0];
const stale = buildRecoveryLoginPrompt(rows, { current: false, adjustments: [{ vehicleId: "c" }] })!;
assert.equal(stale.first, "A");
assert.equal(stale.review, "stale");
assert.equal(stale.incomplete, 2);
assert.deepEqual(stale.next.map((item) => item.code), ["B", "C"]);
const current = buildRecoveryLoginPrompt(rows, { current: true, adjustments: [{ vehicleId: "c" }, { vehicleId: "missing" }] })!;
assert.equal(current.first, "C");
assert.equal(current.next[0].action.kind, "purchaseRequest");
assert.equal(buildRecoveryLoginPrompt(rows.slice(1), null)?.first, null);
console.log("Fleet triage login policy and prioritization passed");
