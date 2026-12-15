# Next-action buttons on the Requests dashboard tiles

Every row in an open `/vehicle-requests` tile shows the human-readable reference (`src/lib/human-ref.ts`), a status line, and one of:

1. a **button** that goes straight to the next action (only when this user may perform it),
2. a muted **"Waiting on <role>"** label when someone else owns the step,
3. nothing (closed tiles, and steps with no existing action).

The decision is the pure function `nextActionFor` / `nextActionForRequest` in `src/lib/request-next-action.ts` (tests: `npm run test:tile-next-action`). It is a UI affordance only: buttons navigate to a page or run a handler that already existed, and **the server remains the source of truth**. No endpoint was added and no server check was changed. The one API addition is a read-only display hint, `viewer_is_trip_driver`, on the existing `GET /api/missions`.

Permission flags come from `GET /api/me/mission-request-can-approve` (`missionPerms`), which evaluates the same server predicates the routes use. Components: `NextActionControl` (`src/components/NextActionControl.tsx`), row status in `src/lib/request-row-label.ts`, strings under `requestNext.*` in `src/i18n/messages.ts` (EN and FR).

## Mapping

| Tile | List component (`src/app/vehicle-requests/page.tsx`) | State | Next action | Route / modal / endpoint | Client check | Server check (source of truth) | "Waiting on" shown to |
|---|---|---|---|---|---|---|---|
| Pending my approval | `renderTileBody` `pending_approval`, `MissionRequestCard` + `PendingMissionApprovalActions` (existing) | approval = pending | Approve / Revise / Reject | existing handlers -> `PATCH /api/missions/[id]` (`approve`/`revise`/`reject`) | tile only exists when `missionPerms.canApprove` | `canApproveMissionRequests` (`missions/[id]/route.ts` `action` branch) | non-approvers (never see this tile); `nextActionFor` returns "Waiting on mission approver" |
| My requests | `my_requests` card | pending | none (Edit / Withdraw unchanged) | - | creator list (`createdByMe`) | withdraw/edit: creator | creator: "Waiting on mission approver" |
| My requests | same | revision requested | **Resubmit** | existing `resubmitMyMission` -> `PATCH /api/missions/[id]` `resubmit` | creator or superadmin | `resubmit`: `created_by_id === user.id` (or superadmin) | anyone else: "Waiting on requestor" |
| My requests | same | approved, no trip | **Create the trip** | link `/trips?mission=<id>` (was bare `/trips`) | creator, fleet management (fleet_lead/manager/admin), superadmin (`canActOnMissionFuel`) | `POST /api/trips`: `assertMissionEligibleForTripCreation` (mission state only; no per-user rule) | others: "Waiting on requestor" |
| Approved awaiting trip | `awaiting_trip` card | approved, active, no `trip_id` | **Create the trip** | link `/trips?mission=<id>` | as above | as above | plain staff, driver who is not the creator, approver: "Waiting on requestor" |
| Allocate vehicles | `awaiting_vehicle` card + `FleetMissionReserveRow` (inline) | trip exists, vehicle missing / UNALLOCATED | **Allocate vehicle** | expands the card and scrolls to the existing inline allocator -> `POST /api/missions/[id]/reserve-vehicle` | `missionPerms.canAllocateVehicle` (includes country-scoped fleet leads, HR `fm:vehicle_allocator`, superadmin) | `canReserveMissionVehicleForOrg` | everyone else: "Waiting on fleet lead" |
| Active | `active` card | vehicle allocated, **not departed** | **Start trip** | link `/trips?trip=<tripId>` (Trips page depart modal) | creator, fleet management, superadmin, or the trip's driver | `POST /api/trips/[id]/depart`: readiness gates; overrides need `canOverridePrerequisite` (no per-user gate otherwise) | others: "Waiting on driver" |
| Active | same | **departed, not checked in** | **Check in / Close out** (+ "Needs closing out" / "past return date" badge) | link `/trips?trip=<tripId>` (Trips page check-in modal) | fleet management (fleet_lead/manager/admin), superadmin, or the trip's driver. The mission's creator alone is **not** enough | main: none. PR #18: `canCheckInTrip` (management or trip driver) and `departed_at` required | others: "Waiting on driver" |
| Capacity arbitration | `arbitration` `<li>` rows | active row | **Defer / Cancel (capacity)** (two existing buttons, a choice rather than one action) | `PATCH /api/missions/[id]` `defer` / `cancel_capacity` | tile only when `missionPerms.canArbitrateCapacity` | `canArbitrateMissionCapacity` (fleet_lead excluded) | - (tile hidden for non-arbitrators) |
| Capacity arbitration | same | deferred / capacity cancelled | **Reactivate** | existing button -> `PATCH` `reactivate` | `canArbitrateCapacity` | `canArbitrateMissionCapacity` | - |
| Driver logistics requests | `vehicle_requests` rows (now a card with a button row under the existing row button) | requested | **Review & approve** | opens the existing `RequestDetailModal` | `canApprove` | `PATCH /api/vehicle-requests/[id]`: `canApproveMissionRequests` / `isFleetManagementForOrg` | others: "Waiting on mission approver" |
| Driver logistics requests | same | approved/requested, no vehicle | **Assign vehicle** | opens the existing `RequestDetailModal` | `canAllocateVehicle` | `POST /api/vehicle-requests/[id]/assign`: `canAllocateFleetVehicleForOrg` | others: "Waiting on fleet lead" |
| Driver logistics requests | same | assigned / completed / rejected / cancelled | none | - | - | - | - |
| Expired / deferred | `expired` card | deferred, capacity cancelled | **Reactivate** | existing arbitration `reactivate` handler (asks for a reason) | `canArbitrateCapacity` | `canArbitrateMissionCapacity` | others: "Waiting on management" |
| Expired / deferred | same | checkout hold | none (its own route `/api/missions/[id]/checkout-hold` is not wired to tiles) | - | - | - | "Waiting on management" |
| Rejected / withdrawn | `rejected_withdrawn` card | closed | none | - | - | no reopen API exists | nobody |
| Fuel for approved missions (panel) | `MissionFuelFundingCard` (row now shows the reference) | per `fuelRequestGate` | Create trip / Raise fuel request / Open deployment budget (unchanged) | `/trips?mission=`, PR app `fuelPrUrl`, `deploymentBudgetUrl` | panel only rendered for creator / fleet management / superadmin | `PATCH set_fuel_disposition`: creator or fleet management; the PR system gates the request | panel is hidden for others; "Waiting for fleet to assign the vehicle" text is existing |

Row status (translated) comes from `missionStatusKey` / `logisticsStatusKey`: awaiting approval, revision requested, awaiting trip, no vehicle allocated, vehicle allocated, trip out, past return date, deferred, capacity cancelled, checkout hold, rejected, withdrawn.

## Consistency with PR #18 (`fix/trip-checkin-gaps`, not merged)

- Start trip is offered only when the trip has not departed; Check in only when it has (`trip_departed_at` set, `trip_checkin_at` empty).
- Check in is offered to fleet management / superadmin and the trip's driver, the same cohort as #18's `canCheckInTrip`. Until #18 merges the server is looser than the button; after it merges they agree.
- `viewer_is_trip_driver` repeats #18's `isTripDriver` match (`trips.driver_id` = `ehs_approved_drivers.id`, matched to the signed-in user by email) in SQL inside `GET /api/missions`. When #18 lands the SQL could call the shared helper.

## Not done / decisions needed

- Reopen: the app has no reopen API for rejected/withdrawn/closed missions, so closed tiles have no action.
- Capacity arbitration is a choice (Defer or Cancel), so there is no single next-action button; the existing two buttons stay.
- Driver logistics (pool queue) rows have no human-readable reference (see PR "Human-readable references": `vehicle_requests` were not given one).
- Create trip / Start trip have no per-user server gate on main. The client uses the existing creator / fleet-management cohort plus the trip driver for Start trip. Tightening the server is a separate decision.
- UI was verified by typecheck, build and render tests only, not in a signed-in browser (Firebase auth).
