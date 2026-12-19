/**
 * Next-action buttons on the /vehicle-requests tiles: visibility per role and tile state,
 * "Waiting on" labels, no button on closed tiles, EN/FR strings.
 * Run: npm run test:tile-next-action
 */
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextActionControl } from "../src/components/NextActionControl";
import { messages } from "../src/i18n/messages";
import {
  nextActionFor,
  nextActionForRequest,
  type NextAction,
  type NextActionItem,
  type NextActionPerms,
  type NextActionUser,
} from "../src/lib/request-next-action";
import { logisticsStatusKey, missionStatusKey } from "../src/lib/request-row-label";
import { canCreateTripForMission, canStartTrip } from "../src/lib/trip-permissions";
import type { RequestTileKey } from "../src/lib/request-tiles";

const TODAY = "2026-12-15";

type Persona = { name: string; user: NextActionUser; perms: NextActionPerms; driverOfTrip?: boolean; hrIds?: string[] };

const CREATOR_ID = "u-requestor";
const personas: Record<string, Persona> = {
  requestor: { name: "requestor", user: { id: CREATOR_ID, role: "employee" }, perms: {} },
  approver: { name: "approver", user: { id: "u-approver", role: "employee" }, perms: { canApprove: true } },
  fleetMgmt: {
    name: "fleet management / allocator",
    user: { id: "u-fleet", role: "fleet_lead" },
    perms: { canAllocateVehicle: true },
  },
  driver: { name: "driver (not creator)", user: { id: "u-driver", role: "driver" }, perms: {}, driverOfTrip: true },
  plain: { name: "plain staff", user: { id: "u-plain", role: "employee" }, perms: {} },
  passenger: {
    name: "passenger (HR id on the manifest)",
    user: { id: "u-pax", role: "employee", name: "Pat Senger" },
    perms: {},
    hrIds: ["EMP-77"],
  },
  namePassenger: { name: "passenger (name only)", user: { id: "u-pax2", role: "employee", name: "Néo  Khumalo" }, perms: {} },
  countryLead: {
    name: "country fleet lead",
    user: { id: "u-country", role: "fleet_lead" },
    perms: { canAllocateVehicle: true, canArbitrateCapacity: false },
  },
  arbitrator: {
    name: "capacity arbitrator",
    user: { id: "u-arb", role: "manager" },
    perms: { canArbitrateCapacity: true },
  },
  superadmin: {
    name: "superadmin",
    user: { id: "u-super", role: "superadmin" },
    perms: { canApprove: true, canAllocateVehicle: true, canArbitrateCapacity: true },
  },
};

const base: NextActionItem = {
  id: "m1",
  approval_status: "approved",
  lifecycle_status: "active",
  created_by_id: CREATOR_ID,
  created_by_name: "Req Uestor",
  transport_mode: "company_vehicle",
  return_date: "2026-12-20",
  passengers: "Neo Khumalo, Someone Else",
  personnel_manifest: JSON.stringify([
    { employee_id: "EMP-77", name: "Patricia Senger-Different", department: null, country: null },
    { employee_id: "EMP-90", name: "Other Person", department: null, country: null },
  ]),
  trip_driver_id: "drv-1",
  designated_driver_register_ids: ["drv-1"],
};
const withTrip = { ...base, trip_id: "t1" };
const withVehicle = { ...withTrip, assigned_vehicle_id: "veh-1", assigned_vehicle_code: "LS-12" };
const departed = { ...withVehicle, trip_departed_at: "2026-12-14T08:00:00Z" };

function act(item: NextActionItem, tile: RequestTileKey, p: Persona): NextAction {
  return nextActionFor(
    {
      ...item,
      viewer_is_trip_driver: !!p.driverOfTrip,
      viewer_hr_employee_ids: p.hrIds ?? [],
      viewer_driver_register_ids: p.driverOfTrip ? ["drv-1"] : [],
    },
    tile,
    p.user,
    p.perms,
    TODAY
  );
}

function expectButton(a: NextAction, kind: NextAction["kind"], why: string): void {
  assert.equal(a.allowed, true, `${why}: allowed`);
  assert.equal(a.kind, kind, `${why}: kind`);
  assert.ok(a.labelKey || a.modal, `${why}: has a label or an existing control`);
}
function expectWaiting(a: NextAction, role: string, why: string): void {
  assert.equal(a.allowed, false, `${why}: not allowed`);
  assert.equal(a.waitingOnRole, role, `${why}: waiting on ${role}`);
}

// ---- Pending my approval
{
  const pending = { ...base, approval_status: "pending" };
  expectButton(act(pending, "pending_approval", personas.approver), "approve", "approver");
  expectButton(act(pending, "pending_approval", personas.superadmin), "approve", "superadmin");
  expectWaiting(act(pending, "pending_approval", personas.plain), "approver", "plain staff");
  expectWaiting(act(pending, "pending_approval", personas.fleetMgmt), "approver", "fleet lead without approver grant");
}

// ---- My requests
{
  const pending = { ...base, approval_status: "pending" };
  expectWaiting(act(pending, "my_requests", personas.requestor), "approver", "own pending request waits on approver");
  assert.equal(act(pending, "my_requests", personas.requestor).labelKey, null, "no button while pending (Edit/Withdraw are separate)");

  const revise = { ...base, approval_status: "revision_requested" };
  expectButton(act(revise, "my_requests", personas.requestor), "resubmit", "creator resubmits");
  expectButton(act(revise, "my_requests", personas.superadmin), "resubmit", "superadmin resubmits");
  expectWaiting(act(revise, "my_requests", personas.plain), "requestor", "other user cannot resubmit");

  const create = act(base, "my_requests", personas.requestor);
  expectButton(create, "create_trip", "creator creates trip");
  assert.equal(create.href, "/trips?mission=m1", "deep-links to the mission, not bare /trips");
}

// ---- Approved, awaiting trip
{
  expectButton(act(base, "awaiting_trip", personas.requestor), "create_trip", "creator");
  expectButton(act(base, "awaiting_trip", personas.fleetMgmt), "create_trip", "fleet management");
  expectButton(act(base, "awaiting_trip", personas.superadmin), "create_trip", "superadmin");
  expectWaiting(act(base, "awaiting_trip", personas.plain), "requestor", "plain staff");
  expectButton(act(base, "awaiting_trip", personas.driver), "create_trip", "designated driver who is not the creator (TIM N7)");
  expectButton(act(base, "awaiting_trip", personas.passenger), "create_trip", "passenger matched on HR employee id");
  expectButton(act(base, "awaiting_trip", personas.namePassenger), "create_trip", "passenger matched on normalized name (best effort)");
  expectWaiting(act(base, "awaiting_trip", personas.approver), "requestor", "approver");
}

// ---- Allocate vehicles
{
  expectButton(act(withTrip, "awaiting_vehicle", personas.fleetMgmt), "allocate_vehicle", "fleet allocator");
  expectButton(act(withTrip, "awaiting_vehicle", personas.countryLead), "allocate_vehicle", "country fleet lead (server-scoped flag)");
  expectButton(act(withTrip, "awaiting_vehicle", personas.superadmin), "allocate_vehicle", "superadmin");
  expectWaiting(act(withTrip, "awaiting_vehicle", personas.requestor), "fleetLead", "requestor");
  expectWaiting(act(withTrip, "awaiting_vehicle", personas.approver), "fleetLead", "approver without allocate");
  expectWaiting(act(withTrip, "awaiting_vehicle", personas.plain), "fleetLead", "plain staff");
}

// ---- Active: Start trip only when not departed (PR #18: Check in only when departed)
{
  for (const p of [personas.requestor, personas.fleetMgmt, personas.driver, personas.superadmin]) {
    const a = act(withVehicle, "active", p);
    expectButton(a, "start_trip", `start trip ${p.name}`);
    assert.equal(a.href, "/trips?trip=t1");
    assert.notEqual(a.kind, "check_in", "never Check in before departure");
  }
  expectWaiting(act(withVehicle, "active", personas.plain), "driver", "plain staff cannot start");
  expectWaiting(act(withVehicle, "active", personas.passenger), "driver", "passengers cannot start the trip");
  expectWaiting(act(withVehicle, "active", personas.namePassenger), "driver", "name-matched passengers cannot start the trip");

  // departed, not checked in: Check in = fleet management or the trip's driver (PR #18 canCheckInTrip)
  for (const p of [personas.driver, personas.fleetMgmt, personas.countryLead, personas.superadmin]) {
    const a = act(departed, "active", p);
    expectButton(a, "check_in", `check in ${p.name}`);
    assert.notEqual(a.kind, "start_trip", "never Start trip after departure");
    assert.equal(a.needsCloseOut, true);
  }
  expectWaiting(act(departed, "active", personas.requestor), "driver", "creator alone cannot check in");
  expectWaiting(act(departed, "active", personas.plain), "driver", "plain staff cannot check in");
  expectWaiting(act(departed, "active", personas.approver), "driver", "approver cannot check in");
  assert.equal(act({ ...departed, return_date: "2026-12-10" }, "active", personas.driver).pastReturn, true, "past return flagged");
  assert.equal(act(departed, "active", personas.driver).pastReturn, false);
}

// ---- Capacity arbitration / Expired-deferred
{
  const deferred = { ...base, lifecycle_status: "deferred" };
  const active = { ...base, lifecycle_status: "active" };
  expectButton(act(active, "arbitration", personas.arbitrator), "resolve_capacity", "arbitrator, active row");
  assert.equal(act(active, "arbitration", personas.arbitrator).labelKey, null, "Defer/Cancel stay as the existing two buttons");
  expectWaiting(act(active, "arbitration", personas.countryLead), "management", "fleet lead is not an arbitrator");
  expectButton(act(deferred, "arbitration", personas.arbitrator), "reactivate", "arbitrator reactivates deferred row");
  expectButton(act(deferred, "expired", personas.superadmin), "reactivate", "expired tile, superadmin");
  expectButton(act({ ...base, lifecycle_status: "capacity_cancelled" }, "expired", personas.arbitrator), "reactivate", "capacity cancelled");
  expectWaiting(act(deferred, "expired", personas.requestor), "management", "requestor sees who owns it");
  expectWaiting(act(deferred, "expired", personas.fleetMgmt), "management", "fleet lead cannot reactivate");
  const hold = act({ ...base, lifecycle_status: "checkout_hold" }, "expired", personas.arbitrator);
  assert.equal(hold.allowed, false, "checkout hold has no tile action");
  assert.equal(hold.labelKey, null);
}

// ---- Closed tiles: no button for anyone
{
  for (const item of [
    { ...base, approval_status: "rejected" },
    { ...base, approval_status: "cancelled" },
    { ...base, lifecycle_status: "withdrawn" },
  ]) {
    for (const p of Object.values(personas)) {
      const a = act(item, "rejected_withdrawn", p);
      assert.equal(a.allowed, false, `closed tile, ${p.name}`);
      assert.equal(a.labelKey, null);
      assert.equal(a.waitingOnRole, undefined);
      assert.equal(renderToStaticMarkup(React.createElement(NextActionControl, { action: a, t: (k: string) => k })), "");
    }
  }
}

// ---- Driver logistics (pool queue) rows
{
  const requested = { status: "requested", assigned_vehicle_id: null };
  expectButton(nextActionForRequest(requested, { canApprove: true }), "review_request", "approver reviews");
  assert.equal(nextActionForRequest(requested, { canApprove: true }).modal, "request_detail");
  expectWaiting(nextActionForRequest(requested, {}), "approver", "plain staff");
  const approved = { status: "approved", assigned_vehicle_id: null };
  expectButton(nextActionForRequest(approved, { canAllocateVehicle: true }), "assign_vehicle", "allocator assigns");
  expectWaiting(nextActionForRequest(approved, {}), "fleetLead", "plain staff on approved, no vehicle");
  const assigned = { status: "approved", display_assigned_vehicle_id: "veh-9" };
  assert.equal(nextActionForRequest(assigned, { canAllocateVehicle: true, canApprove: true }).allowed, false);
  for (const status of ["completed", "rejected", "cancelled", "assigned"]) {
    const a = nextActionForRequest({ status, assigned_vehicle_id: "v" }, { canApprove: true, canAllocateVehicle: true });
    assert.equal(a.allowed, false, status);
    assert.equal(a.waitingOnRole, undefined, status);
  }
}

// ---- Row status keys
{
  assert.equal(missionStatusKey({ ...base, approval_status: "pending" }, TODAY), "awaitingApproval");
  assert.equal(missionStatusKey({ ...base, approval_status: "revision_requested" }, TODAY), "revisionRequested");
  assert.equal(missionStatusKey(base, TODAY), "awaitingTrip");
  assert.equal(missionStatusKey(withTrip, TODAY), "noVehicle");
  assert.equal(missionStatusKey(withVehicle, TODAY), "vehicleAllocated");
  assert.equal(missionStatusKey(departed, TODAY), "tripOut");
  assert.equal(missionStatusKey({ ...departed, return_date: "2026-12-01" }, TODAY), "pastReturn");
  assert.equal(missionStatusKey({ ...base, lifecycle_status: "deferred" }, TODAY), "deferred");
  assert.equal(missionStatusKey({ ...base, approval_status: "rejected" }, TODAY), "rejected");
  assert.equal(logisticsStatusKey({ status: "approved" }), "noVehicle");
  assert.equal(logisticsStatusKey({ status: "approved", assigned_vehicle_id: "v" }), "assigned");
}

// ---- Rendering + EN/FR
{
  const flat = (o: unknown, prefix = ""): string[] =>
    Object.entries(o as Record<string, unknown>).flatMap(([k, v]) =>
      typeof v === "string" ? [`${prefix}${k}`] : flat(v, `${prefix}${k}.`)
    );
  const en = flat((messages.en as unknown as Record<string, unknown>).requestNext).sort();
  const fr = flat((messages.fr as unknown as Record<string, unknown>).requestNext).sort();
  assert.ok(en.length > 20);
  assert.deepEqual(fr, en, "requestNext has identical EN and FR keys");

  const lookup = (loc: "en" | "fr") => (path: string): string => {
    let cur: unknown = messages[loc];
    for (const part of path.split(".")) cur = (cur as Record<string, unknown> | undefined)?.[part];
    return typeof cur === "string" ? cur : `MISSING:${path}`;
  };
  const html = (a: NextAction, loc: "en" | "fr", onModal?: () => void) =>
    renderToStaticMarkup(React.createElement(NextActionControl, { action: a, t: lookup(loc), onModal }));

  const start = act(withVehicle, "active", personas.driver);
  assert.match(html(start, "en"), /<a [^>]*href="\/trips\?trip=t1"[^>]*>Start trip<\/a>/);
  assert.match(html(start, "fr"), />Démarrer le trajet</);
  const wait = act(departed, "active", personas.plain);
  assert.match(html(wait, "en"), /Waiting on driver/);
  assert.match(html(wait, "fr"), /En attente du conducteur/);
  assert.doesNotMatch(html(wait, "en"), /<a |<button/);
  const alloc = act(withTrip, "awaiting_vehicle", personas.fleetMgmt);
  assert.match(html(alloc, "en", () => undefined), /<button[^>]*>Allocate vehicle<\/button>/);
  assert.equal(html(alloc, "en"), "", "modal action without a handler renders nothing rather than a dead button");
  for (const a of [start, wait, alloc]) {
    for (const loc of ["en", "fr"] as const) assert.doesNotMatch(html(a, loc, () => undefined), /MISSING:/);
  }
}

// ---- UI and server agree: tile buttons give exactly what the shared trip-permissions helper (used by the routes) gives
{
  let cells = 0;
  for (const p of Object.values(personas)) {
    for (const driver of [false, true]) {
      const persona = { ...p, driverOfTrip: driver };
      const actor = {
        id: p.user!.id,
        email: p.user!.email,
        name: p.user!.name,
        role: p.user!.role,
        hrEmployeeIds: p.hrIds ?? [],
        driverRegisterIds: driver ? ["drv-1"] : [],
      };
      const tripFacts = { driver_id: "drv-1" };
      const tileCreate = act(base, "awaiting_trip", persona);
      assert.equal(tileCreate.allowed, canCreateTripForMission(actor, base), `create ${p.name} driver=${driver}`);
      const tileStart = act(withVehicle, "active", persona);
      assert.equal(
        tileStart.allowed && tileStart.kind === "start_trip",
        canStartTrip(actor, tripFacts, base),
        `start ${p.name} driver=${driver}`
      );
      cells += 2;
    }
  }
  assert.ok(cells >= 30);
}

console.log("tile next-action tests passed");
