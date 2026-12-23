import assert from "node:assert/strict";
import { mergeFleetUserProfile, type FleetUser } from "../src/lib/fleet-user-profile";
import { canCreateTripForMission, canStartTrip } from "../src/lib/trip-permissions";

// Production-shaped regression: the mission requester is not a passenger and
// has distinct Fleet and Firebase IDs. Server-side trip creation permits them.
const serverProfile: FleetUser = {
  id: "fleet-requester-123",
  firebaseUid: "firebase-sign-in-456",
  email: "requester@example.test",
  firstName: "Test", lastName: "Requester", name: "Test Requester",
  role: "USER", department: "Operations", organizationId: "1pwr_lesotho",
  permissionLevel: 5, isActive: true,
};
const mission = {
  created_by_id: serverProfile.id,
  personnel_manifest: [{ employee_id: "OTHER-1", name: "Another Passenger" }],
  designated_driver_register_ids: [],
};
const firebase = { uid: serverProfile.firebaseUid, email: serverProfile.email };

for (const identity of [null, { firstName: "Test", lastName: "Requester" }]) {
  const user = mergeFleetUserProfile(firebase, identity, serverProfile);
  assert.equal(canCreateTripForMission(serverProfile, mission), true);
  assert.equal(canCreateTripForMission(user, mission), true, "requester's approved mission must remain visible in the Create trip picker");
  assert.equal(canStartTrip(user, { driver_id: "other-driver" }, mission), true, "requester permissions must agree with the server after sign-in");
  assert.equal(user.id, serverProfile.id);
  assert.equal(user.firebaseUid, firebase.uid, "keep the separate UID for identity sync");
  assert.equal(user.role, "USER", "Nexus identity must not change Fleet authority");
}

const unrelated = mergeFleetUserProfile(
  { uid: "unrelated-firebase", email: "other@example.test" }, null,
  { ...serverProfile, id: "other-fleet-user", name: "Other Staff" }
);
assert.equal(canCreateTripForMission(unrelated, mission), false, "do not broaden trip permissions");
const noServerProfile = mergeFleetUserProfile(firebase, { firstName: "Test", isActive: false }, null);
assert.equal(noServerProfile.id, firebase.uid, "retain the existing fallback when whoami is unavailable");
assert.equal(noServerProfile.isActive, false);
assert.equal(noServerProfile.role, "driver");
assert.equal(canCreateTripForMission(noServerProfile, mission), false);
const nexusIdentity = { firstName: "Nexus", lastName: "Identity", role: "superadmin", organizationId: "other-org" };
const canonical = mergeFleetUserProfile(firebase, nexusIdentity, serverProfile);
assert.equal(canonical.name, "Nexus Identity");
assert.equal(canonical.role, serverProfile.role);
assert.equal(canonical.organizationId, serverProfile.organizationId);
assert.equal(canonical.department, serverProfile.department);
assert.equal(canCreateTripForMission(canonical, mission), true, "requester ownership must not depend on display-name matching");
assert.equal(mergeFleetUserProfile({ ...firebase, uid: serverProfile.id }, null, serverProfile).id, serverProfile.id);
console.log("Fleet profile IDs agree with server trip creation/start permissions; identity fallback and unauthorized controls pass.");
