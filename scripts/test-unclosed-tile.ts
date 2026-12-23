/**
 * Needs close-out tile: classification, rows, stage label shared with the job, next actions per role,
 * archived rows under Expired/deferred, EN/FR keys. Run: npm run test:unclosed-tile
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RequestTile } from "../src/components/RequestTiles";
import { messages } from "../src/i18n/messages";
import { cancelTripAction, nextActionFor, type NextActionItem } from "../src/lib/request-next-action";
import { missionStatusKey } from "../src/lib/request-row-label";
import { buildMissionTileGroups, classifyApprovedMission, tilePendingCount, type TileMission } from "../src/lib/request-tiles";
import { DEFAULT_UNCLOSED_CONFIG, describeUnclosed, unclosedLabelText } from "../src/lib/unclosed-archive";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-unclosed-tile-"));
process.env.DB_PATH = path.join(tmpDir, "test.db");

const TODAY = "2026-12-15";
const base = { approval_status: "approved", lifecycle_status: "active", created_by_id: "u-req", created_by_name: "Req" };
type Row = TileMission & NextActionItem & { unclosed_days_overdue?: number };
const row = (id: string, o: Partial<Row>): Row => ({ id, ...base, ...o }) as Row;

const stageLabels = (locale: "en" | "fr") => {
  const s = (messages[locale] as unknown as { unclosed: { stage: Record<string, string> } }).unclosed.stage;
  return { none: s.none, first_sent: s.first_sent, archives_in: s.archives_in, archives_next_run: s.archives_next_run };
};

// ---------- grouping ----------
const rows: Row[] = [
  row("trip-out", { trip_id: "t1", assigned_vehicle_id: "v1", trip_departed_at: "2026-12-01T08:00:00Z", unclosed_kind: "trip", unclosed_days_overdue: 5 }),
  row("trip-planned", { trip_id: "t2", assigned_vehicle_id: "v1", unclosed_kind: "trip", unclosed_days_overdue: 30 }),
  row("no-trip", { trip_id: null, unclosed_kind: "mission", unclosed_days_overdue: 12 }),
  row("fine-active", { trip_id: "t3", assigned_vehicle_id: "v2" }),
  row("fine-awaiting", { trip_id: null }),
  row("archived", { lifecycle_status: "archived_unclosed", trip_id: "t4", assigned_vehicle_id: "v1" }),
];
const g = buildMissionTileGroups({ pendingForApprover: [], mine: [], approvedOrg: rows, canApprove: false });
assert.deepEqual(g.needs_close_out.map((m) => m.id), ["trip-planned", "no-trip", "trip-out"], "most overdue first");
assert.deepEqual(g.active.map((m) => m.id), ["fine-active"], "overdue rows leave Active");
assert.deepEqual(g.awaiting_trip.map((m) => m.id), ["fine-awaiting"], "and Awaiting trip");
assert.deepEqual(g.expired.map((m) => m.id), ["archived"], "archived rows sit under Expired / deferred");
assert.ok(!g.needs_close_out.some((m) => m.id === "archived"), "archived rows are excluded from Needs close-out");
assert.equal(classifyApprovedMission(rows[5]), "expired");
assert.equal(tilePendingCount("needs_close_out", g.needs_close_out), 3);

// A mission appears once in the needs_close_out group even when listed twice.
const dup = buildMissionTileGroups({ pendingForApprover: [], mine: [], approvedOrg: [rows[0], rows[0]], canApprove: false });
assert.equal(dup.needs_close_out.length, 1);

// ---------- tile renders with the count badge ----------
const html = renderToStaticMarkup(
  React.createElement(RequestTile, {
    tileKey: "needs_close_out",
    label: (messages.en as unknown as { unclosed: { tile: { label: string } } }).unclosed.tile.label,
    count: 3,
    pendingCount: 3,
    tone: "red",
    onOpen: () => undefined,
  }),
);
assert.ok(html.includes("request-tile-needs_close_out") && html.includes("Needs close-out") && html.includes("request-tile-badge-needs_close_out"));

// ---------- stage label comes from the same pure function as the job ----------
const end = new Date("2026-12-01T00:00:00Z");
const now = new Date("2026-12-15T07:00:00Z");
const en = stageLabels("en");
const fr = stageLabels("fr");
assert.equal(unclosedLabelText(en, describeUnclosed({ plannedEnd: end }, { firstNoticeAt: null, restartAt: null, notice1At: null, notice2At: null }, now, DEFAULT_UNCLOSED_CONFIG)), "no reminder sent yet");
assert.equal(unclosedLabelText(en, describeUnclosed({ plannedEnd: end }, { firstNoticeAt: null, restartAt: null, notice1At: new Date("2026-12-04T08:00:00Z"), notice2At: null }, now, DEFAULT_UNCLOSED_CONFIG)), "1st reminder sent");
const second = { firstNoticeAt: null, restartAt: null, notice1At: new Date("2026-12-04T08:00:00Z"), notice2At: new Date("2026-12-11T08:00:00Z") };
assert.equal(unclosedLabelText(en, describeUnclosed({ plannedEnd: end }, second, now, DEFAULT_UNCLOSED_CONFIG)), "2nd reminder sent, archives in 7 days");
assert.equal(unclosedLabelText(fr, describeUnclosed({ plannedEnd: end }, second, now, DEFAULT_UNCLOSED_CONFIG)), "2e rappel envoyé, archivage dans 7 jours");

// ---------- next action per role ----------
const user = (id: string, role: string) => ({ id, role });
const requester = user("u-req", "driver");
const fleet = user("u-fleet", "fleet_lead");
const driver = user("u-drv", "driver");
const plain = user("u-plain", "driver");

const out = rows[0] as NextActionItem;
const na = (item: NextActionItem, u: ReturnType<typeof user>) => nextActionFor(item, "needs_close_out", u, {}, TODAY);
assert.equal(na(out, fleet).kind, "check_in");
assert.equal(na(out, fleet).allowed, true);
assert.equal(na({ ...out, viewer_is_trip_driver: true }, driver).allowed, true, "the driver may check in");
assert.equal(na(out, requester).allowed, false, "the requester alone may not check in (PR #18)");
assert.equal(na(out, requester).waitingOnRole, "driver");
const planned = rows[1] as NextActionItem;
assert.equal(na(planned, requester).kind, "start_trip");
assert.equal(na(planned, requester).allowed, true);
assert.equal(na(planned, plain).allowed, false);
const noTrip = rows[2] as NextActionItem;
assert.equal(na(noTrip, requester).kind, "create_trip");
assert.equal(na(noTrip, requester).allowed, true);
assert.equal(na(noTrip, plain).allowed, false);

// Cancel (did not travel): only a trip that never departed, and only when the server said so.
assert.equal(cancelTripAction({ ...planned, unclosed_can_cancel: true }).allowed, true);
assert.equal(cancelTripAction({ ...planned, unclosed_can_cancel: true }).labelKey, "requestNext.action.cancelTrip");
assert.equal(cancelTripAction({ ...planned, unclosed_can_cancel: false }).allowed, false);
assert.equal(cancelTripAction({ ...out, unclosed_can_cancel: true }).kind, "none", "no cancel once departed");
assert.equal(cancelTripAction({ ...noTrip, unclosed_can_cancel: true }).kind, "none", "no cancel for a mission without a trip");

// Reactivate on archived rows: fleet management / arbitrators only.
const archived = rows[5] as NextActionItem;
const ex = (u: ReturnType<typeof user>, perms: Parameters<typeof nextActionFor>[3]) => nextActionFor(archived, "expired", u, perms, TODAY);
assert.equal(ex(fleet, { canFleetManage: true }).kind, "reactivate");
assert.equal(ex(fleet, { canFleetManage: true }).allowed, true);
assert.equal(ex(user("m", "manager"), { canArbitrateCapacity: true }).allowed, true);
assert.equal(ex(requester, {}).allowed, false);
assert.equal(ex(requester, {}).waitingOnRole, "management");
assert.equal(missionStatusKey(archived as never, TODAY), "archivedUnclosed");
// Deferred rows keep their previous rule: fleet management alone is not enough.
assert.equal(nextActionFor({ ...archived, lifecycle_status: "deferred" }, "expired", fleet, { canFleetManage: true }, TODAY).allowed, false);

// ---------- EN / FR keys ----------
function flat(tree: unknown, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tree as Record<string, unknown>)) {
    if (typeof v === "string") out[`${prefix}${k}`] = v;
    else Object.assign(out, flat(v, `${prefix}${k}.`));
  }
  return out;
}
const enFlat = flat((messages.en as unknown as { unclosed: unknown }).unclosed);
const frFlat = flat((messages.fr as unknown as { unclosed: unknown }).unclosed);
assert.deepEqual(Object.keys(enFlat).sort(), Object.keys(frFlat).sort(), "EN and FR have the same unclosed.* keys");
const placeholders = (s: string): string => (s.match(/\{\w+\}/g) || []).sort().join(",");
for (const k of Object.keys(enFlat)) {
  assert.ok(enFlat[k].trim().length > 0 && frFlat[k].trim().length > 0, `non-empty ${k}`);
  assert.equal(placeholders(enFlat[k]), placeholders(frFlat[k]), `placeholders match for ${k}`);
}
for (const required of ["tile.label", "tile.hint", "tile.subtitle", "tile.empty", "stage.none", "stage.first_sent", "stage.archives_in", "archivedBadge", "cancel.button", "email.subjectRemind1", "email.subjectRemind2", "email.subjectArchive"]) {
  assert.ok(enFlat[required], `unclosed.${required}`);
}
for (const locale of ["en", "fr"] as const) {
  const t = messages[locale] as unknown as { requestNext: { action: Record<string, string>; status: Record<string, string> } };
  assert.ok(t.requestNext.action.cancelTrip && t.requestNext.status.archivedUnclosed);
}

// ---------- the endpoint rows come from the same decisions as the job ----------
async function main(): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  const { annotateUnclosed } = await import("../src/lib/unclosed-annotate");
  const { loadUnclosedCandidates } = await import("../src/lib/unclosed-candidates");
  const { planUnclosed } = await import("../src/lib/unclosed-plan");
  const db = getDb();
  const ORG = "1pwr_lesotho";
  db.prepare(
    `INSERT OR REPLACE INTO organizations (id,name,code,country,currency,timezone_offset,active,route_origin_lat,route_origin_lng)
     VALUES (?, 'Lesotho','LS','LS','LSL',2,1,0,0)`,
  ).run(ORG);
  db.prepare(
    `INSERT INTO vehicles (id,organization_id,code,make,model,license_plate,status,asset_class,is_synthetic)
     VALUES ('v1',?,'V-1','Toyota','Hilux','T','operational','4wd',0)`,
  ).run(ORG);
  db.prepare("INSERT INTO users (id, email, name, role, organization_id) VALUES ('u-req','req@1pwr.test','Req','driver',?)").run(ORG);
  db.prepare("INSERT INTO users (id, email, name, role, organization_id) VALUES ('u-fleet','fleet@1pwr.test','Fleet','fleet_lead',?)").run(ORG);
  let seq = 0;
  const mission = (id: string, end: string, tripId: string | null): void => {
    seq += 1;
    db.prepare(
      `INSERT INTO missions (id, organization_id, title, destination, departure_date, return_date, approval_status, lifecycle_status, status, trip_id, created_by_id, created_by_name, ref)
       VALUES (?, ?, 'M', 'Tosing', ?, ?, 'approved', 'active', 'planned', ?, 'u-req', 'Req', ?)`,
    ).run(id, ORG, end, end, tripId, `261201-M${String(seq).padStart(3, "0")}-TOS-LS`);
  };
  mission("mA", "2026-12-01", "tA");
  db.prepare(
    `INSERT INTO trips (id, organization_id, vehicle_id, driver_id, driver_name, odo_start, departure_location, destination, checkout_at, mission_id, departed_at, ref)
     VALUES ('tA', ?, 'v1', '', 'D', 0, 'HQ', 'Tosing', '2026-11-30T08:00:00Z', 'mA', NULL, '261130-T001-TOS-LS')`,
  ).run(ORG);
  db.prepare("UPDATE trips SET unclosed_notice1_at = '2026-12-04T08:00:00.000Z' WHERE id = 'tA'").run();
  mission("mB", "2026-12-10", null);
  mission("mC", "2027-02-01", null);

  const listRows = db.prepare("SELECT id, trip_id FROM missions ORDER BY id").all() as Array<{ id: string; trip_id: string | null }>;
  const annotated = annotateUnclosed(db, ORG, listRows, { id: "u-fleet", role: "fleet_lead", email: "fleet@1pwr.test", organizationId: ORG }, { now });
  const byId = new Map(annotated.map((r) => [r.id, r]));
  const a = byId.get("mA") as Record<string, unknown>;
  assert.equal(a.unclosed_kind, "trip");
  assert.equal(a.unclosed_ref, "261130-T001-TOS-LS", "trip reference shown");
  assert.equal(a.unclosed_days_overdue, 14);
  assert.equal(a.unclosed_label_key, "first_sent");
  assert.equal(a.unclosed_can_cancel, true, "fleet lead may cancel a never-departed trip");
  assert.equal(a.unclosed_departed, false);
  const b = byId.get("mB") as Record<string, unknown>;
  assert.equal(b.unclosed_kind, "mission");
  assert.equal(b.unclosed_days_overdue, 5);
  assert.equal(b.unclosed_can_cancel, false);
  assert.equal("unclosed_kind" in (byId.get("mC") as object), false, "not yet past its planned end");
  const stranger = annotateUnclosed(db, ORG, listRows, { id: "u-x", role: "driver", email: "x@1pwr.test", organizationId: ORG }, { now });
  assert.equal((stranger.find((r) => r.id === "mA") as Record<string, unknown>).unclosed_can_cancel, false);

  // Same decisions as the job's plan.
  const plan = planUnclosed(loadUnclosedCandidates(db), now, DEFAULT_UNCLOSED_CONFIG);
  for (const d of plan.due) {
    const r = byId.get(d.c.missionId as string) as Record<string, unknown>;
    assert.equal(r.unclosed_due, d.stage, `tile and job agree for ${d.c.id}`);
  }
  assert.ok(plan.due.length >= 1);

  // The list endpoint wires the annotation in.
  const route = fs.readFileSync(path.join(__dirname, "..", "src", "app", "api", "missions", "route.ts"), "utf8");
  assert.ok(route.includes("annotateUnclosed"));
  const page = fs.readFileSync(path.join(__dirname, "..", "src", "app", "vehicle-requests", "page.tsx"), "utf8");
  assert.ok(page.includes('missionTile("needs_close_out"') && page.includes("unclosedLabelText"), "tile wired on the Requests dashboard");

  console.log("unclosed-tile: all checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
