/** Server-side loaders feeding the pure helpers in trip-permissions.ts. Identity comes from the verified user, never the request body. */
import type Database from "better-sqlite3";
import type { TripActor, TripMissionFacts } from "@/lib/trip-permissions";

export type VerifiedUserLike = { id: string; email: string; name?: string; role: string };

export function loadTripActor(db: Database.Database, user: VerifiedUserLike): TripActor {
  const email = String(user.email || "").trim().toLowerCase();
  let rows: Array<{ id: string; hr_employee_id: string }> = [];
  if (email) {
    try {
      rows = db
        .prepare("SELECT id, hr_employee_id FROM ehs_approved_drivers WHERE lower(trim(email)) = ?")
        .all(email) as typeof rows;
    } catch {
      rows = [];
    }
  }
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    hrEmployeeIds: rows.map((r) => String(r.hr_employee_id || "").trim()).filter(Boolean),
    driverRegisterIds: rows.map((r) => r.id),
  };
}

/** Designated drivers of a mission: drivers on its departing checklists plus the linked trip's driver. */
export function designatedDriverIdsFor(db: Database.Database, missionIds: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (missionIds.length === 0) return out;
  const ph = missionIds.map(() => "?").join(",");
  const add = (mid: string, did: unknown): void => {
    const v = String(did ?? "").trim();
    if (!v) return;
    const arr = out.get(mid) ?? [];
    if (!arr.includes(v)) arr.push(v);
    out.set(mid, arr);
  };
  for (const r of db
    .prepare(
      `SELECT mission_id, driver_id FROM driver_vehicle_checks
        WHERE lower(direction) = 'departing' AND mission_id IN (${ph}) AND trim(COALESCE(driver_id,'')) != ''`
    )
    .all(...missionIds) as Array<{ mission_id: string; driver_id: string }>) add(r.mission_id, r.driver_id);
  for (const r of db
    .prepare(
      `SELECT m.id AS mission_id, t.driver_id FROM missions m JOIN trips t ON t.id = m.trip_id
        WHERE m.id IN (${ph}) AND trim(COALESCE(t.driver_id,'')) != ''`
    )
    .all(...missionIds) as Array<{ mission_id: string; driver_id: string }>) add(r.mission_id, r.driver_id);
  return out;
}

export function loadMissionTripFacts(db: Database.Database, missionId: string): TripMissionFacts | null {
  const m = db
    .prepare("SELECT created_by_id, passengers, personnel_manifest FROM missions WHERE id = ?")
    .get(missionId) as { created_by_id: string; passengers: string; personnel_manifest: string } | undefined;
  if (!m) return null;
  return { ...m, designated_driver_register_ids: designatedDriverIdsFor(db, [missionId]).get(missionId) ?? [] };
}

/** Per-row facts so the UI can run the very same helpers (the viewer's own identity ids + each mission's designated drivers). */
export function attachTripPermissionFacts<T extends { id: string }>(
  db: Database.Database,
  rows: T[],
  user: VerifiedUserLike | null
): Array<T & { viewer_hr_employee_ids?: string[]; viewer_driver_register_ids?: string[]; designated_driver_register_ids?: string[] }> {
  if (!user) return rows; // anonymous request: no viewer facts (the UI then applies no per-viewer gating)
  const actor = loadTripActor(db, user);
  let designated = new Map<string, string[]>();
  try {
    designated = designatedDriverIdsFor(db, rows.map((r) => r.id));
  } catch (err) {
    console.error("[trip-permissions] designated driver lookup failed", err);
  }
  return rows.map((r) => ({
    ...r,
    viewer_hr_employee_ids: actor?.hrEmployeeIds ?? [],
    viewer_driver_register_ids: actor?.driverRegisterIds ?? [],
    designated_driver_register_ids: designated.get(r.id) ?? [],
  }));
}
