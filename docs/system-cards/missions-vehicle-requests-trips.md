# System card: Missions, vehicle requests, trips

Concise business rules implemented in Fleet Hub for planning missions, optional logistics rows, reservations, and operational trips.

## Actors

| Capability | Who |
|------------|-----|
| Create a **mission** (trip plan) | Any signed-in user (`POST /api/missions`) — includes `missionProfile`, `requiredVehicleClass`, `rrStatus` |
| Approve / reject a **mission** | PR-credentialed mission approvers (manager / admin / superadmin / named HR list). **Fleet lead is excluded** from mission approval — allocates vehicles only after the trip exists. |
| Edit mission fields / reopen approval on material change | Creator while pending, or fleet management; material edits on an approved mission set `approval_status` back to `pending` (`PATCH /api/missions/[id]`) |
| Submit a **vehicle request** (logistics row) | Users on the **EHS approved drivers** register for the org (`ehs_approved_drivers`, matched by email). Superadmin may bypass for testing. Vehicle class may come from the linked **mission** when set. |
| Approve / reject a **vehicle request** (line item in FM) | Same PR-credentialed set as mission approval (`canApproveMissionRequests`) |
| **Reserve** a vehicle on a mission | **Fleet team lead** (`fleet_lead`) or **superadmin** — only after a planned trip exists (`POST /api/missions/[id]/reserve-vehicle`) |
| **Create planned trip** | **Requestor / designated driver** (any authenticated user) after mission approval — `/trips` from approved mission; fleet allocates afterward |
| Legacy assign via vehicle request | `POST /api/vehicle-requests/[id]/assign` — when `mission_id` is set, mirrors mission reservation rules |
| **Arbitrate** capacity (defer / cancel / reactivate lifecycle) | **Management** cohort with `canArbitrateMissionCapacity` — explicitly **not** fleet lead acting alone |
| Create an operational **trip** (checkout) | Authenticated user (`POST /api/trips`); optional `missionId` with readiness gates when mission-linked |
| View a private draft for support | Draft creator, admin/superadmin, or an **IS&T** department user. IS&T visibility is diagnostic and read-only. |
| Edit/delete a private draft | Draft creator or admin/superadmin only. IS&T does not inherit the creator's authority. |

## Lifecycle

1. **Mission** — Created with `approval_status = pending`. **Mission approver (PM)** approves or rejects — not the fleet lead.
2. **Trip (requestor / designated driver)** — After approval, create the planned trip on `/trips` (shell uses synthetic `UNALLOCATED` until Fleet binds a vehicle). This step is named and required before allocation.
3. **Vehicle allocation (fleet lead)** — `POST /api/missions/[id]/reserve-vehicle` only after `trip_id` exists. Syncs the real vehicle onto the open trip.
4. **Vehicle request** (optional queue row) — Logistics line; its `status` is separate from mission approval. Approving the request line is not the same as allocating a vehicle.
5. **Checklist / depart / check-in** — Driver on the allocated trip.

**Do not** auto-create trips on approval. **Do not** allocate before the trip exists.

## IS&T support boundary

- Current and legacy department labels (`IS&T`, `IS & T`, `Information Systems and Technology`, `IT`, and `Information Technology`) are recognized during the naming transition.
- IS&T can inspect private mission and trip drafts to reproduce a support issue.
- IS&T cannot submit, alter, or delete another user's private draft merely because it is visible.
- Any Fleet mutation still requires the actor's own Fleet role, department rule, or named capability. View As and diagnostic visibility never supply write authority.

## Data

- **missions**: `approval_status`, `mission_profile`, `required_vehicle_class`, `assigned_vehicle_id`, `rr_status`, `lifecycle_status` (`active` | `deferred` | `capacity_cancelled`), optional `trip_id`.
  - **Scenario A (2026-07)**: `personnel_manifest[].travel_mode` — `'on_vehicle'` (default) or `'straggler_public_transport'` (passenger missed the company-vehicle departure and is travelling separately by public transport; optional `notes`).
  - **Scenario B (2026-07)**: `transport_mode` — `'company_vehicle'` (default) or `'public_transport'` (entire team travels by public transport, no 1PWR vehicle). When `'public_transport'`, `public_transport_justification` (≥20 chars) is required, `required_vehicle_class` is forced empty, vehicle / DVC / mechanical-inspection / registration-disc gates are skipped, and the trip references a per-org sentinel vehicle (`public_transport_<org>`, `code='PUBLIC-TRANSPORT'`, `is_synthetic=1`) so the trips NOT NULL + FK constraint is satisfied.
- **mission_stops** (ordered by `stop_order`; `missions.destination` and `missions.departure_location` hold the two ends): the stored order is the order driven. Shapes written by the create/edit form (`buildStoredMissionStops`):
  - `one_way`: the stops only (a mission re-shaped to one way by PATCH while it has stops keeps the destination row as the last stop, with its load details).
  - `multi_stop`: stops, then the destination as the last row.
  - `round_trip` with stops: stops, destination, then a closing row with note `Return leg` (the origin).
  - `round_trip` without stops: only the `Return leg` row (destination lives on `missions.destination` only).
  - A last stop that repeats the destination is merged into the destination row (no zero-length leg); its load/notes move to the destination row.
  Older round trips with stops may be stored as stops + `Return leg` with no destination row; every reader goes through `arrangeMissionRoute` (`src/lib/mission-route-summary.ts`), which puts the destination after the stops and before the return leg. The fuel estimate drops the return leg and re-adds the way back once. `PATCH /api/missions/[id]` that changes destination, origin or trip shape without sending `stops` re-shapes the stored rows (`rebuildStoredStopsForRouteChange`). A trip created from the mission copies these rows into `trip_stops` unchanged, so the trip form lists the destination and return rows too.
- **vehicles**: `is_synthetic` (2026-07) — `1` for public-transport sentinel vehicles, `0` for real fleet vehicles. Filtered out of `GET /api/vehicles` listings.
- **vehicle_reservations**: interval per `vehicle_id` / `mission_id`; `status` (`active` | `superseded` | …); overlap enforced in app + transaction.
- **vehicle_requests**: `mission_id` for new inserts; must reference a mission with `approval_status = approved` (unless override). List view may show assigned vehicle from mission via join.
- **ehs_approved_drivers**: Org + email gate for `POST /api/vehicle-requests`.
- **driver_vehicle_checks.driver_hr_employee_id**: immutable HR employee-ID snapshot for the selected driver. The Fleet-local `driver_id` still references the EHS operator register; HR linkage never treats that local ID as an employee ID.

## API summary

| Endpoint | Rule |
|----------|------|
| `POST /api/missions` | Authenticated user |
| `PATCH /api/missions/[id]` | Approvers (`approve` / `reject`); management arbitration (`defer` / `cancel_capacity` / `reactivate`); field updates per permissions |
| `GET /api/missions` | Signed-in Fleet user (401 otherwise). Query `org`, `approvalStatus`, `status`; includes `assigned_vehicle_code` via join. Does not purge drafts (nightly `POST /api/sync/cleanup-drafts` does). `GET /api/missions/[id]` and `GET /api/missions/[id]/transport-mode-change` also require sign-in. |
| `POST /api/missions/[id]/reserve-vehicle` | Fleet lead / superadmin; overlap + status rules |
| `GET /api/missions/[id]/reserve-candidates` | Fleet lead / superadmin |
| `GET /api/missions/arbitration-queue` | Management arbitration cohort only |
| `POST /api/vehicle-requests` | Approved driver + approved mission (class from body or mission) |
| `GET /api/me/vehicle-request-eligibility` | `{ canRequestVehicle, isApprovedDriver }` |
| `GET /api/me/mission-request-can-approve` | `{ canApprove, canFullEdit, canAllocateVehicle, canArbitrateCapacity }` |
| `POST /api/vehicle-requests/[id]/assign` | Fleet lead or superadmin; mission-aware when `mission_id` set |
| `POST /api/trips` | Authenticated user; optional `missionId` + readiness |

## UI

- **Vehicle requests** page: create mission (profile, class, R&R); pending missions for approvers; optional driver logistics form; fleet block to reserve on approved missions; management arbitration card for a chosen departure date; request detail modal uses mission reserve API when the row is mission-linked.
- **Vehicle requests → Create mission form (2026-07)**: a "Team travelling by public transport" toggle switches the mission to `transport_mode = 'public_transport'`. When on, the required-vehicle-class dropdown is disabled and a mandatory justification textarea (≥20 chars) appears. Submits `transportMode` + `publicTransportJustification` to `POST /api/missions`.
- **Driver vehicle check form → passenger manifest (2026-07)**: per-passenger dropdown to mark someone as a straggler (`travel_mode = 'straggler_public_transport'`), visible only on the departing DVC. Optional notes field appears when straggler is selected.

## HR deployment detection (deployments.ts)

Three sources are merged to surface field deployments to HR (newest first):

| Source | Trigger | Vehicle | Anchored on |
|--------|---------|---------|-------------|
| `driver_vehicle_check` | Driver selected on a departing DVC, or passenger on its manifest (`travel_mode = 'on_vehicle'` or absent) | Real vehicle | `trips.departed_at` |
| `straggler_public_transport` | Passenger on a mission manifest with `travel_mode = 'straggler_public_transport'` (Scenario A) | Linked mission's reserved vehicle (may be null if vehicle not yet assigned) | `trips.departed_at` of the linked mission's trip, else `missions.departure_date` |
| `public_transport_mission` | Passenger on a mission with `transport_mode = 'public_transport'` (Scenario B) | None | `trips.departed_at` of the linked mission's trip, else `missions.departure_date` |

Each deployment record carries `source`, `mission_id` (for straggler / public-transport), and `notes` (for straggler) so HR can distinguish them.

The driver is matched through the checklist's `driver_hr_employee_id` snapshot, with the EHS operator register retained as a historical fallback for older checks. The driver must not be added again as a passenger. HR treats the departure timestamp as the canonical start of its six-week timecard policy window; Fleet check-in records the end of the physical trip and does not shorten that policy window.

## Vehicle documents at departure (registration disc, B permit)

| Document | Stored on `vehicles` | Readiness gate (`src/lib/trip-readiness.ts`) | Override at `POST /api/trips/[id]/depart` |
|---|---|---|---|
| Registration disc | `registration_disc_expiry_date` | `registration_disc`: blocked when the mission window ends after expiry | Manager / PR approver with reason |
| Lesotho B permit | `b_permit_number`, `b_permit_expiry_date` ("Valid Until") | `b_permit_expired`: permit expired on the departure day | **None** (`b_permit_expired_no_override`) |
| | | `b_permit`: valid today but expires before the return date | Manager / PR approver with reason |
| | | `b_permit` satisfied with "No B permit on file" when not recorded | n/a (warning only until permits are captured) |

The permit gate applies to vehicles owned by a Lesotho organization, or any vehicle with a permit recorded. The departing Driver Vehicle Check shows a *Vehicle documents* panel (`src/components/VehicleDocumentsPanel.tsx`) with both documents for the selected vehicle; the dashboard raises 60-day, 30-day and expired alerts (`b-permit-*`). Helpers: `src/lib/vehicle-permit.ts`; tests: `npm run test:vehicle-permit`.
