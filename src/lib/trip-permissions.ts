/**
 * Who may Create a trip for a mission and who may Start (depart) a trip.
 *
 * One pure, client-safe module shared by the server routes (POST /api/trips, POST /api/trips/[id]/depart,
 * fed with the verified server-side identity) and the UI (tile buttons, /trips page), so both always agree.
 *
 *   Create trip: mission requester/creator, any passenger, fleet management (+ superadmin), designated driver.
 *   Start trip : requester/creator, fleet management (+ superadmin), the trip's driver.  NOT passengers.
 *
 * Passenger match: authoritative on HR employee id / email / user id (manifest rows); otherwise best-effort on the
 * normalized display name (manifest names and the free-text `passengers` column). See docs/TILE_NEXT_ACTION.md.
 */
import { isFleetManagementRole } from "@/lib/fleet-roles";

export type TripActor =
  | {
      id: string;
      email?: string | null;
      name?: string | null;
      role?: string | null;
      /** HR employee ids this user is known by (from the EHS driver register, matched on email). */
      hrEmployeeIds?: string[] | null;
      /** ehs_approved_drivers ids registered to this user's email. */
      driverRegisterIds?: string[] | null;
    }
  | null
  | undefined;

export type TripMissionFacts = {
  created_by_id?: string | null;
  passengers?: string | null;
  /** JSON string or array of `{ employee_id, name, email?, user_id? }`. */
  personnel_manifest?: unknown;
  /** ehs_approved_drivers ids designated for this mission (departing checklist driver, linked trip driver). */
  designated_driver_register_ids?: string[] | null;
};

export type TripFacts = { driver_id?: string | null } | null | undefined;

const lc = (v: unknown): string => String(v ?? "").trim().toLowerCase();

/** Case/diacritic/punctuation/word-order insensitive person name key; "" when nothing usable. */
export function normalizePersonName(raw: unknown): string {
  return String(raw ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .sort()
    .join(" ");
}

type ManifestRow = { employee_id: string; name: string; email: string; user_id: string };

function manifestRows(raw: unknown): ManifestRow[] {
  let arr: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return [];
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out: ManifestRow[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    out.push({
      employee_id: String(p.employee_id ?? "").trim(),
      name: String(p.name ?? "").trim(),
      email: lc(p.email),
      user_id: String(p.user_id ?? "").trim(),
    });
  }
  return out;
}

function freeTextNames(raw: unknown): string[] {
  return String(raw ?? "")
    .split(/[,;\n&]|\band\b/i)
    .map((s) => s.trim())
    .filter((s) => s && !/^\d+$/.test(s));
}

export function isMissionCreator(actor: TripActor, mission: TripMissionFacts | null | undefined): boolean {
  return !!actor?.id && String(mission?.created_by_id || "") === actor.id;
}

/** Fleet management roles (reused from fleet-roles) plus superadmin. */
export function isTripManager(actor: TripActor): boolean {
  const role = lc(actor?.role);
  return isFleetManagementRole(role) || role === "superadmin";
}

export type PassengerMatch = "id" | "name" | null;

/** "id": HR employee id / email / user id matched (authoritative). "name": normalized name only (best effort). */
export function missionPassengerMatch(actor: TripActor, mission: TripMissionFacts | null | undefined): PassengerMatch {
  if (!actor || !mission) return null;
  const email = lc(actor.email);
  const hrIds = new Set((actor.hrEmployeeIds ?? []).map((s) => String(s).trim()).filter(Boolean));
  const rows = manifestRows(mission.personnel_manifest);
  for (const r of rows) {
    if (r.employee_id && hrIds.has(r.employee_id)) return "id";
    if (r.email && email && r.email === email) return "id";
    if (r.user_id && actor.id && r.user_id === actor.id) return "id";
  }
  const me = normalizePersonName(actor.name);
  if (!me) return null;
  for (const r of rows) if (r.name && normalizePersonName(r.name) === me) return "name";
  for (const n of freeTextNames(mission.passengers)) if (normalizePersonName(n) === me) return "name";
  return null;
}

export function isMissionPassenger(actor: TripActor, mission: TripMissionFacts | null | undefined): boolean {
  return missionPassengerMatch(actor, mission) !== null;
}

function registerMatch(actor: TripActor, ids: Array<string | null | undefined>): boolean {
  const mine = new Set((actor?.driverRegisterIds ?? []).map((s) => String(s).trim()).filter(Boolean));
  return ids.some((id) => {
    const v = String(id ?? "").trim();
    return v !== "" && mine.has(v);
  });
}

/** The mission's designated driver (checklist driver / linked trip driver), or the trip's driver when a trip is given. */
export function isDesignatedDriver(actor: TripActor, mission: TripMissionFacts | null | undefined, trip?: TripFacts): boolean {
  return registerMatch(actor, [...(mission?.designated_driver_register_ids ?? []), trip?.driver_id]);
}

export function isTripDriver(actor: TripActor, trip: TripFacts): boolean {
  return registerMatch(actor, [trip?.driver_id]);
}

export function canCreateTripForMission(actor: TripActor, mission: TripMissionFacts | null | undefined): boolean {
  if (!actor?.id || !mission) return false;
  return (
    isMissionCreator(actor, mission) ||
    isTripManager(actor) ||
    isMissionPassenger(actor, mission) ||
    isDesignatedDriver(actor, mission)
  );
}

export function canStartTrip(actor: TripActor, trip: TripFacts, mission: TripMissionFacts | null | undefined): boolean {
  if (!actor?.id) return false;
  return isMissionCreator(actor, mission) || isTripManager(actor) || isTripDriver(actor, trip);
}

export const CREATE_TRIP_FORBIDDEN =
  "Only the mission requester, a passenger on the mission, the designated driver or fleet management can create the trip for this mission.";
export const START_TRIP_FORBIDDEN =
  "Only the mission requester, the trip's driver or fleet management can start this trip.";
