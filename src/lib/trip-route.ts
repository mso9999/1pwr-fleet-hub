import { isReturnLegStop } from "@/lib/mission-route-summary";

export const TRIP_SHAPES = {
  ONE_WAY: "one_way",
  ROUND_TRIP: "round_trip",
  MULTI_STOP: "multi_stop",
} as const;

export type TripShape = (typeof TRIP_SHAPES)[keyof typeof TRIP_SHAPES];

export interface RouteStopInput {
  location: string;
  loadOut?: string;
  loadIn?: string;
  notes?: string;
}

export interface RouteStopNormalized {
  location: string;
  loadOut: string;
  loadIn: string;
  notes: string;
}

export function normalizeTripShape(raw: unknown): TripShape {
  const s = String(raw || "").toLowerCase();
  if (s === TRIP_SHAPES.ROUND_TRIP) return TRIP_SHAPES.ROUND_TRIP;
  if (s === TRIP_SHAPES.MULTI_STOP) return TRIP_SHAPES.MULTI_STOP;
  return TRIP_SHAPES.ONE_WAY;
}

export function normalizeRouteStops(input: unknown): RouteStopNormalized[] {
  if (!Array.isArray(input)) return [];
  const out: RouteStopNormalized[] = [];
  for (const row of input as RouteStopInput[]) {
    const location = String(row?.location || "").trim();
    if (!location) continue;
    out.push({
      location,
      loadOut: String(row?.loadOut || "").trim(),
      loadIn: String(row?.loadIn || "").trim(),
      notes: String(row?.notes || "").trim(),
    });
  }
  return out;
}

export function validateRoutePlan(args: {
  tripShape: TripShape;
  destination: string;
  stops: RouteStopNormalized[];
}): string | null {
  const destination = args.destination.trim();
  if (!destination) return "Destination is required.";
  if (args.tripShape === TRIP_SHAPES.MULTI_STOP && args.stops.length < 2) {
    return "Multi-stop missions need at least 2 planned stops.";
  }
  if (args.tripShape === TRIP_SHAPES.ROUND_TRIP && args.stops.length < 1) {
    return "Round trips need at least one planned destination stop.";
  }
  return null;
}

export type RouteStopWithCoords = RouteStopNormalized & {
  lat?: number | null;
  lng?: number | null;
};

function sameLocation(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * A final stop that is the destination itself would store a zero-length
 * destination-to-destination leg. Drop it; whatever load/notes it carried moves
 * onto the destination stop.
 */
function dropTrailingDestination(
  waypoints: RouteStopWithCoords[],
  destination: string
): { waypoints: RouteStopWithCoords[]; carried: RouteStopWithCoords | null } {
  let list = waypoints;
  let carried = null as RouteStopWithCoords | null;
  while (destination && list.length > 0 && sameLocation(String(list[list.length - 1].location || ""), destination)) {
    const dup = list[list.length - 1];
    carried = {
      ...dup,
      loadOut: dup.loadOut || carried?.loadOut || "",
      loadIn: dup.loadIn || carried?.loadIn || "",
      notes: dup.notes || carried?.notes || "",
      lat: dup.lat ?? carried?.lat ?? null,
      lng: dup.lng ?? carried?.lng ?? null,
    };
    list = list.slice(0, -1);
  }
  return { waypoints: list, carried };
}

/**
 * Stops persisted on mission_stops. The destination also lives on missions.destination.
 * - one way: the stops only
 * - multi-stop: stops, then the destination
 * - round trip: just the return leg when there are no stops; otherwise stops,
 *   destination, return leg (so the stored order is the order driven)
 * A last stop that repeats the destination is merged into the destination stop.
 */
export function buildStoredMissionStops(args: {
  tripShape: TripShape;
  originLabel: string;
  destination: string;
  waypoints: RouteStopWithCoords[];
  destinationLat?: number | null;
  destinationLng?: number | null;
  originLat?: number | null;
  originLng?: number | null;
}): RouteStopWithCoords[] {
  const origin = args.originLabel.trim() || "HQ";
  const destination = args.destination.trim();
  const cleaned = args.waypoints.filter((s) => String(s.location || "").trim());
  const returnStop: RouteStopWithCoords = {
    location: origin,
    loadOut: "",
    loadIn: "",
    notes: "Return leg",
    lat: args.originLat ?? null,
    lng: args.originLng ?? null,
  };

  if (args.tripShape === TRIP_SHAPES.ONE_WAY) {
    return cleaned;
  }
  const { waypoints, carried } = dropTrailingDestination(cleaned, destination);
  const destStop: RouteStopWithCoords = {
    location: destination,
    loadOut: carried?.loadOut || "",
    loadIn: carried?.loadIn || "",
    notes: carried?.notes || "",
    lat: args.destinationLat ?? carried?.lat ?? null,
    lng: args.destinationLng ?? carried?.lng ?? null,
  };
  if (args.tripShape === TRIP_SHAPES.ROUND_TRIP) {
    // With no stops the destination stays on missions.destination only (unchanged).
    // With stops, the destination is stored between the stops and the return leg so
    // the stored order is the driving order and a trip created from the mission
    // carries the whole itinerary: stops, destination, back to the origin.
    const carriesData = !!(destStop.loadOut || destStop.loadIn || destStop.notes);
    return waypoints.length > 0 || carriesData ? [...waypoints, destStop, returnStop] : [returnStop];
  }
  return [...waypoints, destStop];
}

/**
 * Re-shape already stored stops when a mission's destination, origin or trip shape
 * changes and the caller did not send a new stop list. The old destination stop and
 * return leg are removed and the stops are built again for the new route, so the old
 * destination is never read back as an ordinary stop. Stop order, loads, notes and
 * coordinates are kept. A destination that did not change keeps its own stop data.
 */
export function rebuildStoredStopsForRouteChange(args: {
  tripShape: TripShape;
  originLabel: string;
  destination: string;
  previousDestination: string;
  previousOriginLabel?: string;
  /** Stored stops in stop_order. */
  stored: RouteStopWithCoords[];
}): RouteStopWithCoords[] {
  const origin = args.originLabel.trim() || "HQ";
  const previousOrigin = (args.previousOriginLabel ?? args.originLabel).trim() || "HQ";
  let rest = args.stored.filter((s) => String(s.location || "").trim());
  let returnLeg: RouteStopWithCoords | null = null;
  const last = rest[rest.length - 1];
  if (last && isReturnLegStop(last, previousOrigin)) {
    returnLeg = last;
    rest = rest.slice(0, -1);
  }
  const lastRest = rest[rest.length - 1];
  const prevDest = args.previousDestination.trim();
  if (
    lastRest &&
    prevDest &&
    sameLocation(String(lastRest.location || ""), prevDest) &&
    (!sameLocation(prevDest, args.destination) || args.tripShape === TRIP_SHAPES.ONE_WAY)
  ) {
    rest = rest.slice(0, -1);
  }
  return buildStoredMissionStops({
    tripShape: args.tripShape,
    originLabel: origin,
    destination: args.destination,
    waypoints: rest,
    originLat: sameLocation(origin, previousOrigin) ? (returnLeg?.lat ?? null) : null,
    originLng: sameLocation(origin, previousOrigin) ? (returnLeg?.lng ?? null) : null,
  });
}

export function routeStopsEqual(a: RouteStopNormalized[], b: RouteStopNormalized[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].location !== b[i].location ||
      a[i].loadOut !== b[i].loadOut ||
      a[i].loadIn !== b[i].loadIn ||
      a[i].notes !== b[i].notes
    ) {
      return false;
    }
  }
  return true;
}
