# Trip Check-in API

**Audience:** Fleet Hub developers/agents and integrators. Companion to [TRIP_DEPARTURE.md](TRIP_DEPARTURE.md).

## Endpoint

### `PATCH /api/trips/{trip_id}/checkin`

**Auth:** Firebase bearer token, verified server-side. Unauthenticated callers get `401`.

**Who may check in:**

- Fleet management (`fleet_lead`, `manager`, `admin`, `superadmin`), or
- the trip's driver: `trips.driver_id` is an `ehs_approved_drivers.id`, and the signed-in user's email must equal that record's email (compared as `lower(trim(email))` on both sides). A driver with a blank EHS email can only be checked in by fleet management.

**Body (JSON):**

| Field | Type | Notes |
|---|---|---|
| `odoEnd` | number | Required. Must be ≥ the trip's `odo_start`. Numeric strings accepted. |
| `arrivalLocation` | string | Required (trimmed). |
| `issuesObserved` | string | Optional. Non-empty creates a work order (see below). |
| `loadIn` | string | Optional. |

**Responses (checked in this order):**

| Status | `reason` | When |
|---|---|---|
| 401 | – | No/invalid bearer token. |
| 404 | – | Trip not found. |
| 403 | `forbidden` | Caller is neither fleet management nor the trip's driver. |
| 409 | `not_departed` | Trip has no `departed_at`. Use `POST /api/trips/{id}/depart` first. |
| 409 | `already_checked_in` | `checkin_at` already set (also returned if a concurrent request won the race). |
| 400 | `odo_end_required`, `arrival_location_required`, `odo_end_below_start` | Validation. |
| 200 | – | The updated trip row. |

**Legacy trips.** A trip with no `departed_at` **and** no `mission_id` (created before missions were mandatory, so it can never be departed) may be checked in by fleet management only. Drivers get `409 not_departed`. The audit `after` JSON carries `legacy_no_departure_checkin: true`.

## What it does (one transaction)

1. `UPDATE trips ... WHERE id = ? AND checkin_at IS NULL`; zero rows changed rolls everything back and returns `409 already_checked_in`.
2. Sets `odo_end`, `arrival_location`, `checkin_at`, `issues_observed`, `load_in`, `distance`.
3. Releases `missions.trip_id` for the linked mission.
4. Vehicle: location and `total_mileage_km` (max) updated; status `deployed` → `operational` with a vehicle `status_log` row (only on a real change).
5. Trip `status_log` row `checked-out` → `checked-in` with the signed-in user as actor.
6. If `issuesObserved` is non-empty and the vehicle exists: a work order (`inspection-flagged`, `reported`) with an allocated `work_order_number`, `symptom` = the issues text, and a `work_order_status_history` row.
7. After the transaction, a `record_mutation_log` entry (`action = checkin`).

## Related: `PATCH /api/trips/{trip_id}`

- `checkinAt` is rejected (`400 use_checkin_endpoint`); only the endpoint above sets it.
- `driverId`, `odoStart`, `odoEnd`, `distance`, `arrivalLocation`, `issuesObserved`, `loadIn`, `checkoutAt` and `source` may only be **changed** by fleet management. Other callers get `403 management_only_fields` with a `fields` array. Resending an unchanged value is accepted, so the edit form keeps working. The same rule covers trips that are already checked in.

## `GET /api/trips`

When the request carries a valid bearer token each row includes `viewer_is_driver` (boolean), which the UI uses to show **Check In** to the trip's driver.

## Expected return

When a trip is created from a mission without an explicit `expectedReturnAt`, it defaults to the last second of the mission return day in the **organisation's** timezone (`organizations.timezone_offset`): Lesotho (+2) → `…T21:59:59.000Z`. `GET /api/dashboard` adds `expected_return_date` (organisation-local `YYYY-MM-DD`) to each active trip for display.
