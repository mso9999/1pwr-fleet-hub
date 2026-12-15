/**
 * Run: npx tsx scripts/test-mission-stops-storage.ts
 */
import assert from "node:assert/strict";
import { buildStoredMissionStops, TRIP_SHAPES } from "../src/lib/trip-route";

const round = buildStoredMissionStops({
  tripShape: TRIP_SHAPES.ROUND_TRIP,
  originLabel: "HQ",
  destination: "KET",
  waypoints: [],
  originLat: null,
  originLng: null,
});
assert.equal(round.length, 1);
assert.equal(round[0]?.location, "HQ");
assert.equal(round[0]?.notes, "Return leg");
assert.equal(
  round.some((s) => s.location === "KET"),
  false,
  "destination must not be duplicated as a stop when stored on missions.destination"
);

const roundWithStops = buildStoredMissionStops({
  tripShape: TRIP_SHAPES.ROUND_TRIP,
  originLabel: "HQ",
  destination: "LSB",
  waypoints: [
    { location: "MAT", loadOut: "", loadIn: "", notes: "" },
    { location: "MAS", loadOut: "", loadIn: "", notes: "" },
  ],
});
assert.deepEqual(
  roundWithStops.map((s) => s.location),
  ["MAT", "MAS", "LSB", "HQ"],
  "round trip with stops: stops, destination, then the return leg"
);
assert.equal(roundWithStops[3]?.notes, "Return leg");

const multi = buildStoredMissionStops({
  tripShape: TRIP_SHAPES.MULTI_STOP,
  originLabel: "HQ",
  destination: "KET",
  waypoints: [{ location: "MAK", loadOut: "", loadIn: "", notes: "" }],
});
assert.deepEqual(
  multi.map((s) => s.location),
  ["MAK", "KET"]
);

const dupDest = buildStoredMissionStops({
  tripShape: TRIP_SHAPES.ROUND_TRIP,
  originLabel: "HQ",
  destination: "LSB",
  waypoints: [
    { location: "MAT", loadOut: "", loadIn: "", notes: "" },
    { location: "LSB", loadOut: "", loadIn: "", notes: "" },
  ],
});
assert.deepEqual(
  dupDest.map((s) => s.location),
  ["MAT", "LSB", "HQ"],
  "a final stop equal to the destination is stored once"
);

console.log("mission stops storage tests passed");
