import type Database from "better-sqlite3";

export type FleetUserIdentity = {
  fleetUserId: string;
  email: string | null;
  firebaseUid: string | null;
};

export function lookupFleetUserIdentity(
  db: Database.Database,
  fleetUserId: string
): FleetUserIdentity | null {
  const id = String(fleetUserId || "").trim();
  if (!id || id === "integration") return null;
  const row = db
    .prepare("SELECT id, email, firebase_uid FROM users WHERE id = ?")
    .get(id) as { id: string; email: string | null; firebase_uid: string | null } | undefined;
  if (!row) return { fleetUserId: id, email: null, firebaseUid: null };
  return {
    fleetUserId: String(row.id),
    email: row.email ? String(row.email).trim() || null : null,
    firebaseUid: row.firebase_uid ? String(row.firebase_uid).trim() || null : null,
  };
}

/** PR System needs a Firebase UID or a real email — not HR integration pseudo-approvers. */
export function isResolvableApproverIdentity(identity: FleetUserIdentity | null): boolean {
  if (!identity) return false;
  return Boolean(identity.firebaseUid || identity.email);
}

export function resolveMissionApproverIdentity(
  db: Database.Database,
  row: { approved_by_id?: unknown }
): { identity: FleetUserIdentity | null; resolvable: boolean } {
  const identity = lookupFleetUserIdentity(db, String(row.approved_by_id || ""));
  return { identity, resolvable: isResolvableApproverIdentity(identity) };
}

export function resolveMissionCreatorIdentity(
  db: Database.Database,
  row: { created_by_id?: unknown }
): FleetUserIdentity | null {
  return lookupFleetUserIdentity(db, String(row.created_by_id || ""));
}