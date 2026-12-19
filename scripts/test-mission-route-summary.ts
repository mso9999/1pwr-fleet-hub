/**
 * Run: npx tsx scripts/test-mission-route-summary.ts
 */
import assert from "node:assert/strict";
import { formatMissionRouteSummary } from "../src/lib/mission-route-summary";

assert.equal(
  formatMissionRouteSummary({
    departureLocation: "HQ",
    destination: "KET",
    stops: [
      { location: "KET", stop_order: 1 },
      { location: "HQ", stop_order: 2 },
    ],
  }),
  "HQ → KET → HQ",
  "legacy rows with dest duplicated in stops"
);

assert.equal(
  formatMissionRouteSummary({
    departureLocation: "HQ",
    destination: "KET",
    stops: [{ location: "HQ", stop_order: 1 }],
  }),
  "HQ → KET → HQ",
  "new storage: remote end in missions.destination, return leg in stops"
);

assert.equal(
  formatMissionRouteSummary({
    departureLocation: "HQ",
    destination: "KET",
    stops: [],
  }),
  "HQ → KET"
);

assert.equal(
  formatMissionRouteSummary({
    departureLocation: "HQ",
    destination: "LSB",
    stops: [
      { location: "MAT", stop_order: 1 },
      { location: "MAS", stop_order: 2 },
      { location: "LSB", stop_order: 3 },
      { location: "HQ", stop_order: 4, notes: "Return leg" },
    ],
  }),
  "HQ → MAT → MAS → LSB → HQ",
  "round trip with stops, destination stored as a stop"
);

assert.equal(
  formatMissionRouteSummary({
    departureLocation: "HQ",
    destination: "LSB",
    stops: [
      { location: "MAT", stop_order: 1 },
      { location: "MAS", stop_order: 2 },
      { location: "HQ", stop_order: 3, notes: "Return leg" },
    ],
  }),
  "HQ → MAT → MAS → LSB → HQ",
  "older round trip with stops: destination goes after the stops, before the way back"
);

const oldNotifierConcat = ["HQ", "KET", "HQ", "KET"].join(" → ");
const fixed = formatMissionRouteSummary({
  departureLocation: "HQ",
  destination: "KET",
  stops: [
    { location: "KET", stop_order: 1 },
    { location: "HQ", stop_order: 2 },
  ],
});
assert.notEqual(fixed, oldNotifierConcat);

console.log("mission route summary tests passed");
