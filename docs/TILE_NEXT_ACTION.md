# Next-action buttons on the Requests dashboard tiles

Every row in an open `/vehicle-requests` tile shows the human-readable reference (`src/lib/human-ref.ts`), a status line, and one of:

1. a **button** that goes straight to the next action (only when this user may perform it),
2. a muted **"Waiting on <role>"** label when someone else owns the step,
3. nothing (closed tiles, and steps with no existing action).

The decision is the pure function `nextActionFor` / `nextActionForRequest` in `src/lib/request-next-action.ts` (tests: `npm run test:tile-next-action`). Buttons navigate to a page or run a handler that already existed, and **the server remains the source of truth**. Create trip and Start trip are now enforced on the server with the same helper the buttons use (see "Who may Create trip / Start trip"); every other check is unchanged. `GET /api/missions` and `GET /api/trips` return read-only per-viewer facts (`viewer_is_trip_driver`, `viewer_hr_employee_ids`, `viewer_driver_register_ids`, `designated_driver_register_ids`, `trip_driver_id`) so the UI can run the helper.

Permission flags come from `GET /api/me/mission-request-can-approve` (`missionPerms`), which evaluates the same server predicates the routes use. Components: `NextActionControl` (`src/components/NextActionControl.tsx`), row status in `src/lib/request-row-label.ts`, strings under `requestNext.*` in `src/i18n/messages.ts` (EN and FR).

## Mapping

| Tile | List component (`src/app/vehicle-requests/page.tsx`) | State | Next action | Route / modal / endpoint | Client check | Server check (source of truth) | "Waiting on" shown to |
|---|---|---|---|---|---|---|---|
| Pending my approval | `renderTileBody` `pending_approval`, `MissionRequestCard` + `PendingMissionApprovalActions` (existing) | approval = pending | Approve / Revise / Reject | existing handlers -> `PATCH /api/missions/[id]` (`approve`/`revise`/`reject`) | tile only exists when `missionPerms.canApprove` | `canApproveMissionRequests` (`missions/[id]/route.ts` `action` branch) | non-approvers (never see this tile); `nextActionFor` returns "Waiting on mission approver" |
| My requests | `my_requests` card | pending | none (Edit / Withdraw unchanged) | - | creator list (`createdByMe`) | withdraw/edit: creator | creator: "Waiting on mission approver" |
| My requests | same | revision requested | **Resubmit** | existing `resubmitMyMission` -> `PATCH /api/missions/[id]` `resubmit` | creator or superadmin | `resubmit`: `created_by_id === user.id` (or superadmin) | anyone else: "Waiting on requestor" |
| My requests | same | approved, no trip | **Create the trip** | link `/trips?mission=<id>` (was bare `/trips`) | `canCreateTripForMission` (requester, passenger, fleet management, superadmin, designated driver) | `POST /api/trips`: same helper -> 403 `create_trip_forbidden`; then `assertMissionEligibleForTripCreation` (mission state) | others: "Waiting on requestor" |
| Approved awaiting trip | `awaiting_trip` card | approved, active, no `trip_id` | **Create the trip** | link `/trips?mission=<id>` | as above | as above | plain staff, approver: "Waiting on requestor" |
| Allocate vehicles | `awaiting_vehicle` card + `FleetMissionReserveRow` (inline) | trip exists, vehicle missing / UNALLOCATED | **Allocate vehicle** | expands the card and scrolls to the existing inline allocator -> `POST /api/missions/[id]/reserve-vehicle` | `missionPerms.canAllocateVehicle` (includes country-scoped fleet leads, HR `fm:vehicle_allocator`, superadmin) | `canReserveMissionVehicleForOrg` | everyone else: "Waiting on fleet lead" |
| Active | `active` card | vehicle allocated, **not departed** | **Start trip** | link `/trips?trip=<tripId>` (Trips page depart modal) | `canStartTrip` (requester, fleet management, superadmin, the trip's driver; not passengers) | `POST /api/trips/[id]/depart`: same helper -> 403 `start_trip_forbidden`; then readiness gates; overrides need `canOverridePrerequisite` | others: "Waiting on driver" |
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

## Who may Create trip / Start trip (server-enforced)

One pure helper, `src/lib/trip-permissions.ts` (`canCreateTripForMission`, `canStartTrip`), is used by the routes (identity from the verified Firebase user via `server-auth.ts`, never from the request body) and by the UI (tile buttons, the `/trips` Start trip button, the mission picker in the trip form).

| Action | Allowed | Not allowed |
|---|---|---|
| Create trip | mission requester/creator (`missions.created_by_id`), any passenger of the mission, fleet management (`fleet_lead`, `manager`, `admin`), superadmin, the mission's designated driver | everyone else (plain staff, unrelated drivers) -> 403 |
| Start trip (depart) | requester/creator, fleet management, superadmin, the trip's driver (`trips.driver_id`) | passengers, everyone else -> 403 |

Enforced paths: `POST /api/trips` (trip creation, and `action=saveDraft` when a `missionId` is given) and `POST /api/trips/[id]/depart`. Left alone: `/api/integrations/v1/*` (machine paths on integration-key auth; they create/read missions and read trips, they do not create or depart trips), `PATCH/DELETE /api/trips/[id]` and check-in (not create/start), and the `scripts/parse-whatsapp-trips.ts` CLI importer.

**Designated driver.** Missions store no driver column. Before a trip exists the designated driver is the driver named on a departing vehicle check linked to the mission (`driver_vehicle_checks.mission_id`); once a trip exists it is also `trips.driver_id`. A user is that driver when the `ehs_approved_drivers` row (matched on the user's email) has that id. The `driverId` sent in a create request is deliberately not trusted for this.

**Passengers.** Matched in this order, first hit wins:
1. Authoritative: a `personnel_manifest` row whose `employee_id` equals one of the user's HR employee ids (known when the user is in the EHS driver register: `ehs_approved_drivers.hr_employee_id` matched on email), or whose `email` or `user_id` equals the user's, when those fields are present.
2. Best effort: the user's display name, normalized (case, accents, punctuation and word order ignored; "Khumalo, Neo" = "Neo Khumalo"), equals a manifest row's `name` or one name in the free-text `passengers` column (split on commas, `;`, `&`, "and", newlines; bare numbers ignored).

**Limitation.** Manifest rows carry the HR `employee_id` and name only, and the `users` table has no HR employee id, so a passenger who is not in the EHS driver register can only be matched by name. Two people with the same normalized name would both match, and a passenger recorded under a different spelling will not. Name matches only ever grant Create trip (never Start trip). The fix is to store the HR employee id (or email) on `users`; then step 1 covers everyone.

Tests: `npm run test:trip-permissions` (helper matrix plus the real route handlers on a temp SQLite DB with a mocked verified user) and the UI/server agreement matrix in `npm run test:tile-next-action`.

## Consistency with PR #18 (`fix/trip-checkin-gaps`, not merged)

- Start trip is offered only when the trip has not departed; Check in only when it has (`trip_departed_at` set, `trip_checkin_at` empty).
- Check in is offered to fleet management / superadmin and the trip's driver, the same cohort as #18's `canCheckInTrip`. Until #18 merges the server is looser than the button; after it merges they agree.
- (Start trip uses the shared helper's trip-driver match; Check in still uses the display hint below.) `viewer_is_trip_driver` repeats #18's `isTripDriver` match (`trips.driver_id` = `ehs_approved_drivers.id`, matched to the signed-in user by email) in SQL inside `GET /api/missions`. When #18 lands the SQL could call the shared helper.

## Not done / decisions needed

- Reopen: the app has no reopen API for rejected/withdrawn/closed missions, so closed tiles have no action.
- Capacity arbitration is a choice (Defer or Cancel), so there is no single next-action button; the existing two buttons stay.
- Driver logistics (pool queue) rows have no human-readable reference (see PR "Human-readable references": `vehicle_requests` were not given one).
- UI was verified by typecheck, build and render tests only, not in a signed-in browser (Firebase auth).
