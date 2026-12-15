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
import {
  buildStoredMissionStops,
  normalizeRouteStops,
  rebuildStoredStopsForRouteChange,
  routeStopsEqual,
  TRIP_SHAPES,
  validateRoutePlan,
} from "../src/lib/trip-route";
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

  // 5. A last stop that repeats the destination does not store a zero-length destination-to-destination leg.
  const locs = (list: Array<{ location: string }>) => list.map((s) => s.location);
  assert.deepEqual(
    locs(buildStoredMissionStops({ tripShape: TRIP_SHAPES.ROUND_TRIP, originLabel: "HQ", destination: "LSB", waypoints: [sitePin("MAT", MAT), sitePin("MAS", MAS), sitePin("LSB", LSB)] })),
    ["MAT", "MAS", "LSB", "HQ"],
    "round trip: final stop equal to the destination is not stored twice"
  );
  assert.deepEqual(
    locs(buildStoredMissionStops({ tripShape: TRIP_SHAPES.ROUND_TRIP, originLabel: "HQ", destination: "LSB", waypoints: [sitePin("MAT", MAT), sitePin("lsb", LSB)] })),
    ["MAT", "LSB", "HQ"],
    "match ignores case"
  );
  assert.deepEqual(
    locs(buildStoredMissionStops({ tripShape: TRIP_SHAPES.ROUND_TRIP, originLabel: "HQ", destination: "LSB", waypoints: [sitePin("LSB", LSB)] })),
    ["HQ"],
    "only stop is the destination: same as a plain round trip"
  );
  const withLoad = buildStoredMissionStops({
    tripShape: TRIP_SHAPES.ROUND_TRIP,
    originLabel: "HQ",
    destination: "LSB",
    waypoints: [{ ...sitePin("LSB", LSB), loadOut: "drill rods", notes: "ask for Thabo" }],
  });
  assert.deepEqual(locs(withLoad), ["LSB", "HQ"]);
  assert.equal(withLoad[0].loadOut, "drill rods", "load details of the dropped stop move to the destination stop");
  assert.equal(withLoad[0].notes, "ask for Thabo");
  const multiDup = buildStoredMissionStops({ tripShape: TRIP_SHAPES.MULTI_STOP, originLabel: "HQ", destination: "LSB", waypoints: [sitePin("MAT", MAT), sitePin("LSB", LSB)] });
  assert.deepEqual(locs(multiDup), ["MAT", "LSB"], "multi-stop: no LSB to LSB leg");
  assert.deepEqual(
    locs(buildStoredMissionStops({ tripShape: TRIP_SHAPES.ROUND_TRIP, originLabel: "HQ", destination: "LSB", waypoints: [sitePin("LSB", LSB), sitePin("MAT", MAT)] })),
    ["LSB", "MAT", "LSB", "HQ"],
    "a visit to the destination earlier in the run is kept"
  );

  // 6. Changing destination / trip shape / origin without resending stops re-shapes the stored stops.
  const rb = (over: Partial<Parameters<typeof rebuildStoredStopsForRouteChange>[0]>) =>
    rebuildStoredStopsForRouteChange({
      tripShape: TRIP_SHAPES.ROUND_TRIP,
      originLabel: "HQ",
      destination: "LSB",
      previousDestination: "LSB",
      stored,
      ...over,
    });
  const summary = (dest: string, list: Array<{ location: string; notes?: string }>) =>
    formatMissionRouteSummary({ departureLocation: "HQ", destination: dest, stops: asRows(list) });

  const newDest = rb({ destination: "KET" });
  assert.deepEqual(locs(newDest), ["MAT", "MAS", "KET", "HQ"], "old destination LSB is dropped, not left as a stop");
  assert.equal(summary("KET", newDest), "HQ → MAT → MAS → KET → HQ");
  assert.equal(newDest[0].lat, MAT.lat, "stop coordinates are kept");
  assert.equal(newDest[3].lat, HQ.lat, "return leg coordinates are kept");

  const toMulti = rb({ tripShape: TRIP_SHAPES.MULTI_STOP });
  assert.deepEqual(locs(toMulti), ["MAT", "MAS", "LSB"], "round trip to multi-stop: return leg removed, destination kept once");
  const backToRound = rebuildStoredStopsForRouteChange({ tripShape: TRIP_SHAPES.ROUND_TRIP, originLabel: "HQ", destination: "LSB", previousDestination: "LSB", stored: toMulti });
  assert.deepEqual(locs(backToRound), ["MAT", "MAS", "LSB", "HQ"], "multi-stop back to round trip");
  assert.deepEqual(locs(rb({ tripShape: TRIP_SHAPES.ONE_WAY })), ["MAT", "MAS", "LSB"], "one way with stops keeps the destination as the last stop");

  const legacy = [sitePin("MAT", MAT), sitePin("MAS", MAS), { ...sitePin("HQ", HQ), notes: "Return leg" }];
  assert.deepEqual(locs(rb({ stored: legacy, destination: "KET", previousDestination: "LSB" })), ["MAT", "MAS", "KET", "HQ"], "older shape: destination only on the mission");
  assert.deepEqual(locs(rb({ stored: legacy })), ["MAT", "MAS", "LSB", "HQ"], "older shape, shape unchanged by caller: becomes the new shape");

  const stopless = [{ location: "HQ", loadOut: "", loadIn: "", notes: "Return leg", lat: null, lng: null }];
  assert.deepEqual(locs(rb({ stored: stopless, destination: "KET", previousDestination: "LSB" })), ["HQ"], "round trip without stops stays as it was");
  assert.deepEqual(locs(rb({ stored: stopless, tripShape: TRIP_SHAPES.ONE_WAY })), [], "round trip to one way, no stops");
  assert.deepEqual(locs(rb({ stored: [], tripShape: TRIP_SHAPES.ROUND_TRIP })), ["HQ"], "one way to round trip, no stops");

  const newOrigin = rb({ originLabel: "MAF", previousOriginLabel: "HQ", destination: "LSB" });
  assert.deepEqual(locs(newOrigin), ["MAT", "MAS", "LSB", "MAF"], "origin change moves the return leg");
  assert.equal(newOrigin[3].lat, null, "old origin coordinates are not carried to the new origin");

  const keepsData = rb({
    stored: [{ ...sitePin("MAT", MAT), loadOut: "poles" }, { location: "LSB", loadOut: "", loadIn: "meters", notes: "", lat: LSB.lat, lng: LSB.lng }, { ...sitePin("HQ", HQ), notes: "Return leg" }],
    tripShape: TRIP_SHAPES.MULTI_STOP,
  });
  assert.equal(keepsData[0].loadOut, "poles");
  assert.equal(keepsData[1].loadIn, "meters", "an unchanged destination keeps its own load details and coordinates");
  assert.equal(keepsData[1].lat, LSB.lat);
  assert.equal(validateRoutePlan({ tripShape: TRIP_SHAPES.ROUND_TRIP, destination: "KET", stops: normalizeRouteStops(newDest) }), null);

  // 7. Rebuilding to one way with stops keeps the destination as the last stop (not the first).
  const toOne = rb({ tripShape: TRIP_SHAPES.ONE_WAY });
  assert.deepEqual(locs(toOne), ["MAT", "MAS", "LSB"]);
  assert.equal(summary("LSB", toOne), "HQ → MAT → MAS → LSB", "one way with stops reads origin, stops, destination");
  assert.deepEqual(
    labels(missionFuelWaypoints({ ...input, tripShape: "one_way", stops: toOne })),
    ["HQ", "MAT", "MAS", "LSB"],
    "fuel waypoints for the rebuilt one-way mission"
  );
  const oneWayNewDest = rb({ tripShape: TRIP_SHAPES.ONE_WAY, destination: "KET" });
  assert.deepEqual(locs(oneWayNewDest), ["MAT", "MAS", "KET"], "one way with a new destination: old destination dropped, new one last");
  assert.equal(summary("KET", oneWayNewDest), "HQ → MAT → MAS → KET");
  const oneWayLegacy = rb({ stored: legacy, tripShape: TRIP_SHAPES.ONE_WAY });
  assert.deepEqual(locs(oneWayLegacy), ["MAT", "MAS", "LSB"], "older round trip (no destination row) to one way");
  const loaded = [
    { ...sitePin("MAT", MAT), loadOut: "poles" },
    { location: "LSB", loadOut: "", loadIn: "meters", notes: "ask for Thabo", lat: LSB.lat, lng: LSB.lng },
    { ...sitePin("HQ", HQ), notes: "Return leg" },
  ];
  const oneWayLoaded = rb({ stored: loaded, tripShape: TRIP_SHAPES.ONE_WAY });
  assert.deepEqual(locs(oneWayLoaded), ["MAT", "LSB"]);
  assert.equal(oneWayLoaded[1].loadIn, "meters", "destination row keeps its load and notes when rebuilt to one way");
  assert.equal(oneWayLoaded[1].notes, "ask for Thabo");
  assert.equal(oneWayLoaded[1].lat, LSB.lat);
  const loadedOnly = rb({ stored: [{ location: "LSB", loadOut: "", loadIn: "meters", notes: "", lat: null, lng: null }, { ...sitePin("HQ", HQ), notes: "Return leg" }], tripShape: TRIP_SHAPES.ONE_WAY });
  assert.deepEqual(locs(loadedOnly), ["LSB"], "no stops but destination load details: the row is kept");
  assert.deepEqual(locs(rb({ stored: stopless, tripShape: TRIP_SHAPES.ONE_WAY })), [], "plain one way without stops stays empty");
  assert.equal(summary("LSB", rb({ stored: stopless, tripShape: TRIP_SHAPES.ONE_WAY })), "HQ → LSB");

  // 8. Multi-stop whose only stop is the destination: one check, same answer for the form and the server.
  const onlyDest = buildStoredMissionStops({ tripShape: TRIP_SHAPES.MULTI_STOP, originLabel: "HQ", destination: "LSB", waypoints: [sitePin("LSB", LSB)] });
  const problem = validateRoutePlan({ tripShape: TRIP_SHAPES.MULTI_STOP, destination: "LSB", stops: normalizeRouteStops(onlyDest) });
  assert.match(String(problem), /between the origin and the destination/, "clear message instead of '2 planned stops'");
  const okMulti = buildStoredMissionStops({ tripShape: TRIP_SHAPES.MULTI_STOP, originLabel: "HQ", destination: "LSB", waypoints: [sitePin("MAT", MAT), sitePin("LSB", LSB)] });
  assert.equal(validateRoutePlan({ tripShape: TRIP_SHAPES.MULTI_STOP, destination: "LSB", stops: normalizeRouteStops(okMulti) }), null);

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
