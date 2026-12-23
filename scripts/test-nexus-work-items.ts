/**
 * Nexus My Work provider mapping (docs: API/NEXUS_WORK_ITEMS.md).
 * Run: npx tsx scripts/test-nexus-work-items.ts
 */
import assert from "node:assert/strict";
import { fleetWorkItems, nexusCounts, sqliteToIso, type FleetWorkMission } from "../src/lib/nexus-work-items";

const m = (id: string, extra: Partial<FleetWorkMission>): FleetWorkMission => ({
  id, title: `Mission ${id}`, approval_status: "pending", lifecycle_status: "active",
  created_at: "2026-12-01 08:00:00", updated_at: "2026-12-02 09:30:00", departure_date: "2026-12-20", ...extra,
});

assert.equal(sqliteToIso("2026-12-02 09:30:00"), "2026-12-02T09:30:00.000Z");
assert.equal(sqliteToIso("2026-12-20"), "2026-12-20T00:00:00.000Z");
assert.equal(sqliteToIso(""), null);
assert.equal(sqliteToIso("not a date"), null);

// Requester only: pending = waiting on approver; approved without trip = their action; others hidden.
const requester = fleetWorkItems({
  mine: [
    m("a", {}),
    m("b", { approval_status: "approved" }),
    m("c", { approval_status: "approved", trip_id: "t1" }),
    m("d", { approval_status: "rejected" }),
    m("e", { approval_status: "pending", lifecycle_status: "withdrawn" }),
  ],
  pendingForApprover: [],
  approvedForAllocator: [],
});
assert.deepEqual(requester.map((i) => [i.id, i.kind, i.stateClass]), [
  ["fm/mission/a", "my_mission_request", "waiting"],
  ["fm/mission/b", "create_trip", "open"],
]);
assert.deepEqual(requester[0].destination, { toolId: "fm", destinationId: "mission", recordId: "a" });
assert.equal(requester[0].updatedAt, "2026-12-02T09:30:00.000Z");
assert.equal(requester[0].dueAt, "2026-12-20T00:00:00.000Z");

// Approver who also requested the same mission: counted once, as the approval action.
const approver = fleetWorkItems({
  mine: [m("a", {})],
  pendingForApprover: [m("a", {}), m("p", {}), m("r", { approval_status: "revision_requested" })],
  approvedForAllocator: [],
});
assert.deepEqual(approver.map((i) => [i.id, i.kind]), [["fm/mission/a", "mission_approval"], ["fm/mission/p", "mission_approval"]]);

// Allocator: only approved missions with a trip and no physical vehicle.
const lead = fleetWorkItems({
  mine: [],
  pendingForApprover: [],
  approvedForAllocator: [
    m("v1", { approval_status: "approved", trip_id: "t1" }),
    m("v2", { approval_status: "approved", trip_id: "t2", assigned_vehicle_id: "unallocated_ls" }),
    m("v3", { approval_status: "approved", trip_id: "t3", assigned_vehicle_id: "veh-9", assigned_vehicle_code: "LS-09" }),
  ],
});
assert.deepEqual(lead.map((i) => i.id), ["fm/mission/v1", "fm/mission/v2"]);
assert.ok(lead.every((i) => i.kind === "vehicle_allocation" && i.stateClass === "open"));

assert.deepEqual(nexusCounts([...requester, ...lead], Date.parse("2026-12-21T00:00:00Z")), { awaitingMe: 3, overdue: 4, blocked: 0 });
console.log("nexus-work-items: all assertions passed");
