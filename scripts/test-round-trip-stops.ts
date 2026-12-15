#!/usr/bin/env tsx
/**
 * Round trips with stops (one mission covering several sites, then back to base).
 * Run: npx tsx scripts/test-round-trip-stops.ts   (npm run test:round-trip-stops)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Use a throwaway database and never touch the network (OSRM falls back to straight-line x 1.4).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-round-trip-stops-"));
process.env.DB_PATH = path.join(tmpDir, "test.db");
globalThis.fetch = (async () => {
  throw new Error("offline");
}) as typeof fetch;

import { buildTripWaypoints, estimatedRoadKm } from "../src/lib/route-distance";
import { buildStoredMissionStops, normalizeRouteStops, routeStopsEqual, TRIP_SHAPES, validateRoutePlan } from "../src/lib/trip-route";
import { arrangeMissionRoute, formatMissionRouteSummary } from "../src/lib/mission-route-summary";

const HQ = { lat: -29.315, lng: 27.487 };
const MAT = { lat: -29.6, lng: 28.2 };
const MAS = { lat: -29.4, lng: 28.6 };
const LSB = { lat: -29.9, lng: 28.1 };
const sitePin = (code: string, p: { lat: number; lng: number }) => ({ location: code, loadOut: "", loadIn: "", notes: "", lat: p.lat, lng: p.lng });

function legKm(points: Array<{ lat: number; lng: number }>): number {
  let km = 0;
  for (let i = 0; i < points.length - 1; i += 1) km += estimatedRoadKm(points[i], points[i + 1]);
  return Math.round(km * 10) / 10;
}

async function main(): Promise<void> {
  const { insertPlannedMission } = await import("../src/lib/missions");
  const { getDb } = await import("../src/lib/db");
  const { missionFuelWaypoints, estimateFuelBudget, buildMissionFuelSnapshot } = await import("../src/lib/fuel-estimate");

  // 1. Storage: stops, destination, return leg (in driving order); stop-less round trip unchanged.
  const waypoints = [sitePin("MAT", MAT), sitePin("MAS", MAS)];
  const stored = buildStoredMissionStops({
    tripShape: TRIP_SHAPES.ROUND_TRIP,
    originLabel: "HQ",
    destination: "LSB",
    waypoints,
    destinationLat: LSB.lat,
    destinationLng: LSB.lng,
    originLat: HQ.lat,
    originLng: HQ.lng,
  });
  assert.deepEqual(stored.map((s) => s.location), ["MAT", "MAS", "LSB", "HQ"]);
  assert.equal(stored[3].notes, "Return leg");
  const plain = buildStoredMissionStops({
    tripShape: TRIP_SHAPES.ROUND_TRIP,
    originLabel: "HQ",
    destination: "LSB",
    waypoints: [],
  });
  assert.deepEqual(plain.map((s) => s.location), ["HQ"], "round trip without stops stores only the return leg, as before");
  assert.equal(validateRoutePlan({ tripShape: TRIP_SHAPES.ROUND_TRIP, destination: "LSB", stops: normalizeRouteStops(stored) }), null);

  // 2. Reading: the same order for the summary, whichever shape the stops were saved in.
  const asRows = (list: Array<{ location: string; notes?: string }>) => list.map((s, i) => ({ location: s.location, notes: s.notes || "", stop_order: i + 1 }));
  assert.equal(
    formatMissionRouteSummary({ departureLocation: "HQ", destination: "LSB", stops: asRows(stored) }),
    "HQ → MAT → MAS → LSB → HQ"
  );
  assert.equal(
    formatMissionRouteSummary({
      departureLocation: "HQ",
      destination: "LSB",
      stops: asRows([{ location: "MAT" }, { location: "MAS" }, { location: "HQ", notes: "Return leg" }]),
    }),
    "HQ → MAT → MAS → LSB → HQ",
    "older round trip with stops (destination only on the mission): destination goes after the stops"
  );
  assert.equal(formatMissionRouteSummary({ departureLocation: "HQ", destination: "LSB", stops: [] }), "HQ → LSB");
  const arranged = arrangeMissionRoute({ departureLocation: "", destination: "LSB", stops: asRows(stored) });
  assert.equal(arranged.origin, "HQ");
  assert.deepEqual(arranged.path.map((p) => p.label), ["MAT", "MAS", "LSB"]);
  assert.equal(arranged.returnLeg?.location, "HQ");

  // 3. Waypoints for routing and fuel: origin, stops, destination; the closing leg is added once.
  const input = {
    tripShape: "round_trip",
    departureLocation: "HQ",
    departureLat: HQ.lat,
    departureLng: HQ.lng,
    destination: "LSB",
    destinationLat: LSB.lat,
    destinationLng: LSB.lng,
  };
  const newShape = missionFuelWaypoints({ ...input, stops: stored });
  const oldShape = missionFuelWaypoints({ ...input, stops: [...waypoints, { location: "HQ", notes: "Return leg", lat: HQ.lat, lng: HQ.lng }] });
  const labels = (w: Array<{ label?: string }>) => w.map((x) => x.label);
  assert.deepEqual(labels(newShape), ["HQ", "MAT", "MAS", "LSB"]);
  assert.deepEqual(labels(oldShape), ["HQ", "MAT", "MAS", "LSB"], "older stored round trips are read in the same order");
  assert.deepEqual(labels(missionFuelWaypoints({ ...input, stops: [{ location: "HQ", notes: "Return leg" }] })), ["HQ", "LSB"]);
  const oneWayMulti = missionFuelWaypoints({ ...input, tripShape: "multi_stop", stops: [sitePin("MAT", MAT), sitePin("LSB", LSB)] });
  assert.deepEqual(labels(oneWayMulti), ["HQ", "MAT", "LSB"], "non round-trip missions are unchanged");

  const pts = newShape.map((w) => ({ lat: Number(w.lat), lng: Number(w.lng) }));
  const path = buildTripWaypoints(pts, "round_trip");
  assert.equal(path.length, 5);
  assert.deepEqual(path[4], pts[0], "the route closes back at the origin exactly once");
  const expectedKm = legKm([HQ, MAT, MAS, LSB, HQ]);
  assert.equal(legKm(path), expectedKm);
  assert.ok(expectedKm > legKm(buildTripWaypoints([HQ, LSB], "round_trip")), "stops add distance to the plain round trip");

  const db = getDb();
  const est = await estimateFuelBudget(db, {
    organizationId: "1pwr_lesotho",
    tripShape: "round_trip",
    waypoints: newShape,
    kmPerLitre: 8,
    pumpPricePerLitre: 20,
  });
  assert.equal(est.ok, true);
  assert.equal(est.legs.length, 4, "HQ-MAT, MAT-MAS, MAS-LSB, LSB-HQ");
  assert.equal(est.route?.totalKm, expectedKm);
  assert.deepEqual(
    est.legs.map((l) => [l.labelFrom, l.labelTo]),
    [["HQ", "MAT"], ["MAT", "MAS"], ["MAS", "LSB"], ["LSB", "HQ"]]
  );
  const snap = await buildMissionFuelSnapshot(db, {
    organizationId: "1pwr_lesotho",
    transportMode: "company_vehicle",
    ...input,
    stops: stored,
    kmPerLitre: 8,
    disposition: "pr_requested",
  } as Parameters<typeof buildMissionFuelSnapshot>[1]);
  assert.equal(snap.fuel_total_km, expectedKm, "fuel snapshot covers the stops and the way back");
  assert.equal(JSON.parse(snap.fuel_legs_json).length, 4);

  // 4. Save and read through the database; the trip form then sees the same stops in the same order.
  const missionId = insertPlannedMission(db, {
    organizationId: "1pwr_lesotho",
    title: "MAT MAS LSB",
    destination: "LSB",
    departureLocation: "HQ",
    departureDate: "2026-12-20",
    returnDate: "2026-12-21",
    missionType: "other",
    passengers: "A B",
    crewSize: 1,
    personnelManifest: [],
    loadoutSummary: "",
    notes: "",
    createdById: "u1",
    createdByName: "Test",
    tripShape: "round_trip",
    stops: stored,
    initialApprovalStatus: "pending",
  } as Parameters<typeof insertPlannedMission>[1]);
  const rows = db
    .prepare("SELECT location, load_out, load_in, notes, lat, lng, stop_order FROM mission_stops WHERE mission_id = ? ORDER BY stop_order")
    .all(missionId) as Array<{ location: string; load_out: string; load_in: string; notes: string; lat: number | null; lng: number | null; stop_order: number }>;
  assert.deepEqual(rows.map((r) => r.location), ["MAT", "MAS", "LSB", "HQ"]);
  assert.equal(rows[0].lat, MAT.lat);
  assert.equal(rows[3].notes, "Return leg");
  assert.equal(
    (db.prepare("SELECT trip_shape FROM missions WHERE id = ?").get(missionId) as { trip_shape: string }).trip_shape,
    "round_trip"
  );
  const planned = rows.map((r) => ({ location: r.location, loadOut: r.load_out, loadIn: r.load_in, notes: r.notes }));
  assert.equal(routeStopsEqual(planned, normalizeRouteStops(planned)), true, "trip form prefill matches the plan, so no route-change reason is needed");

  // The trip created from the mission stores the stops it is sent, in order (same insert as POST /api/trips).
  const tripId = "trip-test-1";
  db.prepare("PRAGMA foreign_keys = OFF").run();
  const stopStmt = db.prepare(
    "INSERT INTO trip_stops (id, trip_id, stop_number, location, load_out, load_in, notes) VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?)"
  );
  normalizeRouteStops(planned).forEach((s, i) => stopStmt.run(tripId, i + 1, s.location, s.loadOut, s.loadIn, s.notes));
  const tripRows = db.prepare("SELECT location FROM trip_stops WHERE trip_id = ? ORDER BY stop_number").all(tripId) as Array<{ location: string }>;
  assert.deepEqual(tripRows.map((r) => r.location), ["MAT", "MAS", "LSB", "HQ"]);

  console.log("round-trip stops tests passed");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
