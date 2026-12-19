/**
 * Canonical mission route text — matches vehicle-requests `missionRouteSummary`
 * (origin → ordered stops, destination, then the return leg of a round trip).
 */

export type MissionRouteStopLike = {
  location?: string | null;
  stop_order?: number | null;
  notes?: string | null;
};

export function missionOriginLabel(departureLocation?: string | null): string {
  const origin = String(departureLocation || "").trim();
  return origin || "HQ";
}

/**
 * True when a stop is the closing leg of a round trip: it is labelled
 * "Return leg", or it names the origin again.
 */
export function isReturnLegStop(stop: MissionRouteStopLike, origin: string): boolean {
  if (/return leg/i.test(String(stop.notes || ""))) return true;
  const loc = String(stop.location || "").trim().toLowerCase();
  return loc !== "" && loc === origin.trim().toLowerCase();
}

export type ArrangedMissionRoute<T extends MissionRouteStopLike> = {
  origin: string;
  /**
   * Everything after the origin, in the order the vehicle visits it, ending at
   * the destination. "stop" is null when the destination is not a stored stop.
   */
  path: Array<{ label: string; stop: T | null }>;
  /** The stored closing leg back to the origin, when the mission has one. */
  returnLeg: T | null;
};

/**
 * One reading of a mission's route, shared by the summary text, the map and the
 * fuel estimate.
 *
 * Stored stops come in three shapes:
 *  - multi-stop / new round trip with stops: [...stops, destination, (return leg)]
 *  - round trip without stops: [return leg] (destination lives on missions.destination)
 *  - older round trips with stops: [...stops, return leg], destination only on
 *    missions.destination. The destination is the turn-around point, so it goes
 *    after the stops and before the return leg.
 * If the destination is missing and there is no return leg, it keeps its old
 * position straight after the origin.
 */
export function arrangeMissionRoute<T extends MissionRouteStopLike>(args: {
  departureLocation?: string | null;
  destination?: string | null;
  stops?: T[] | null;
}): ArrangedMissionRoute<T> {
  const origin = missionOriginLabel(args.departureLocation);
  const dest = String(args.destination || "").trim();
  const ordered = [...(Array.isArray(args.stops) ? args.stops : [])]
    .filter((s) => String(s.location || "").trim() !== "")
    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
  let returnLeg: T | null = null;
  let body = ordered;
  const last = ordered[ordered.length - 1];
  if (last && isReturnLegStop(last, origin)) {
    returnLeg = last;
    body = ordered.slice(0, -1);
  }
  const labelOf = (s: T): string => String(s.location || "").trim();
  const stopPath = body.map((s) => ({ label: labelOf(s), stop: s as T | null }));
  const destLower = dest.toLowerCase();
  const hasDestInStops = dest !== "" && body.some((s) => labelOf(s).toLowerCase() === destLower);
  if (dest === "" || hasDestInStops) {
    return { origin, path: stopPath, returnLeg };
  }
  const destEntry = { label: dest, stop: null as T | null };
  if (returnLeg || stopPath.length === 0) {
    return { origin, path: [...stopPath, destEntry], returnLeg };
  }
  return { origin, path: [destEntry, ...stopPath], returnLeg };
}

export function formatMissionRouteSummary(args: {
  departureLocation?: string | null;
  destination?: string | null;
  stops?: MissionRouteStopLike[] | null;
  /** " -> " or " → " */
  separator?: string;
}): string {
  const sep = args.separator ?? " → ";
  const arranged = arrangeMissionRoute(args);
  const labels = [arranged.origin, ...arranged.path.map((p) => p.label)];
  if (arranged.returnLeg) labels.push(String(arranged.returnLeg.location || "").trim());
  return labels.join(sep);
}
