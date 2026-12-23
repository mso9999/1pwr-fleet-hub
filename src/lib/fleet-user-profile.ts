export interface FleetUser {
  id: string;
  firebaseUid: string;
  email: string;
  firstName: string;
  lastName: string;
  name: string;
  role: string;
  department: string;
  organizationId: string;
  permissionLevel: number;
  isActive: boolean;
}

interface NexusIdentity {
  email?: string;
  firstName?: string;
  lastName?: string;
  isActive?: boolean;
}

/** Keep Nexus identity separate from the Fleet authority returned by whoami. */
export function mergeFleetUserProfile(
  firebase: { uid: string; email?: string | null },
  identity: NexusIdentity | null,
  serverProfile: FleetUser | null
): FleetUser {
  return {
    // Missions store users.id, not the Firebase UID. UI permissions must use
    // the same verified Fleet identity as POST /api/trips.
    id: serverProfile?.id || firebase.uid,
    firebaseUid: firebase.uid,
    email: identity?.email || serverProfile?.email || firebase.email || "",
    firstName: identity?.firstName || serverProfile?.firstName || "",
    lastName: identity?.lastName || serverProfile?.lastName || "",
    name:
      `${identity?.firstName || ""} ${identity?.lastName || ""}`.trim() ||
      serverProfile?.name || identity?.email || "",
    role: serverProfile?.role || "driver",
    department: serverProfile?.department || "",
    organizationId: serverProfile?.organizationId || "1pwr_lesotho",
    permissionLevel: serverProfile?.permissionLevel || 5,
    isActive: identity ? identity.isActive !== false : true,
  };
}
