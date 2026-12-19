import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { submitWithMissionDuplicateReview } from "../src/lib/mission-submission-review";

const db = new Database(":memory:");
db.exec(`
  CREATE TABLE missions (
    id TEXT PRIMARY KEY, organization_id TEXT, created_by_id TEXT, title TEXT, destination TEXT,
    departure_location TEXT, departure_date TEXT, return_date TEXT, approval_status TEXT, status TEXT,
    lifecycle_status TEXT, created_at TEXT, updated_at TEXT, trip_id TEXT, assigned_vehicle_id TEXT,
    rejection_reason TEXT, hr_request_id TEXT, linked_manifest_ids TEXT
  );
  CREATE TABLE trips (mission_id TEXT);
  CREATE TABLE vehicle_requests (mission_id TEXT, status TEXT);
  CREATE TABLE vehicle_reservations (mission_id TEXT, status TEXT);
  CREATE TABLE mission_pr_links (mission_id TEXT);
  CREATE TABLE record_mutation_log (
    id TEXT, entity_type TEXT, entity_id TEXT, organization_id TEXT, action TEXT, actor_id TEXT,
    actor_name TEXT, actor_role TEXT, actor_department TEXT, before_json TEXT, after_json TEXT,
    reason TEXT, created_at TEXT
  );
`);
const actor = { id: "u1", name: "Driver", role: "employee", department: "" };
const plan = { organizationId: "ls", createdById: actor.id, title: "Meter check", destination: "Ha Tlhabeli",
  departureLocation: "HQ", departureDate: "2026-12-18", returnDate: "2026-12-18" };
const put = (id: string, approval = "pending", input = plan) => db.prepare(`
  INSERT INTO missions (id, organization_id, created_by_id, title, destination, departure_location,
    departure_date, return_date, approval_status, status, lifecycle_status, created_at, updated_at)
  VALUES (?,?,?,?,?,?,?,?,?,'planned','active',datetime('now'),datetime('now'))
`).run(id,input.organizationId,input.createdById,input.title,input.destination,input.departureLocation,
  input.departureDate,input.returnDate,approval);
const inspect = (query = plan) => {
  const result = submitWithMissionDuplicateReview(db, query, undefined, actor, () => {
    throw new Error("Review should stop the write");
  });
  assert(!result.ok);
  return result.review;
};
const status = (id: string) => db.prepare("SELECT approval_status FROM missions WHERE id=?").pluck().get(id);
put("prior", "revision_requested");
put("other-user", "pending", { ...plan, createdById: "u2" });
put("other-country", "pending", { ...plan, organizationId: "bj" });
assert.deepEqual(inspect().missions.map((r) => r.id), ["prior"], "match only same country and requester");
const review = inspect({ ...plan, destination: "Ha-Tlhabeli", departureDate: "2026-12-19", returnDate: "2026-12-19" });
assert.deepEqual(review.missions[0].differences, ["dates"], "one-day slip and punctuation");
assert(inspect().missions[0].editable);
assert(inspect().missions[0].replaceable);
const token = inspect().reviewToken;
assert.throws(() => submitWithMissionDuplicateReview(db, plan, { action: "replace", token, missionId: "prior" }, actor, () => {
  put("failed");
  throw new Error("Simulated insert failure");
}), /Simulated insert failure/);
assert.equal(status("prior"), "revision_requested");
assert.equal(status("failed"), undefined, "failed new mission rolled back with original intact");
put("draft", "draft");
const draft = { ...plan, excludeMissionId: "draft" };
const draftReview = inspect(draft);
const changed = submitWithMissionDuplicateReview(db, draft, { action: "replace", token, missionId: "prior" }, actor, () => "unexpected");
assert.equal(changed.ok, false, "review token applies to exact candidate plan");
const done = submitWithMissionDuplicateReview(db, draft, { action: "replace", token: draftReview.reviewToken, missionId: "prior" }, actor, () => {
  db.prepare("UPDATE missions SET approval_status='pending' WHERE id='draft'").run();
  return "draft";
});
assert(done.ok);
assert.equal(done.replacedId, "prior");
assert.equal(status("prior"), "cancelled");
assert.equal(status("draft"), "pending");
assert.equal(db.prepare("SELECT count(*) FROM record_mutation_log WHERE entity_id='prior'").pluck().get(), 1);

db.prepare("INSERT INTO mission_pr_links VALUES ('draft')").run();
assert.equal(inspect().missions[0].replaceable, false, "a linked PR cannot be retired by replacement");
db.prepare("DELETE FROM mission_pr_links").run();
db.prepare("INSERT INTO vehicle_requests VALUES ('draft','requested')").run();
assert.equal(inspect().missions[0].replaceable, false, "linked requests cannot be retired by the duplicate dialog");
db.prepare("UPDATE missions SET approval_status='approved' WHERE id='draft'").run();
const approved = inspect();
assert.equal(approved.missions[0].editable, false);
assert.equal(approved.missions[0].replaceable, false);
assert.equal(submitWithMissionDuplicateReview(db, plan, { action: "replace", token: approved.reviewToken, missionId: "draft" }, actor, () => "unexpected").ok, false);
assert.equal(submitWithMissionDuplicateReview(db, plan, { action: "separate", token: approved.reviewToken, reason: "short" }, actor, () => "unexpected").ok, false);
const separate = submitWithMissionDuplicateReview(db, plan, { action: "separate", token: approved.reviewToken, reason: "Different crew and repair objective" }, actor, () => { put("new"); return "new"; });
assert(separate.ok);
assert.equal(separate.separateReason, "Different crew and repair objective");
assert.equal(status("draft"), "approved");
assert.equal(status("new"), "pending");
assert.equal(inspect().missions.length, 2);
assert.equal(submitWithMissionDuplicateReview(db, { ...plan, destination: "MAK" }, { action: "replace", token, missionId: "prior" }, actor, () => "unexpected").ok, false);
db.close();
console.log("Mission submission duplicate review: transactional replace, revision/draft, scope, permissions and explicit separate confirmed.");
