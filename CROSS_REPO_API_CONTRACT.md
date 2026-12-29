# Cross-Repo API Contract — Fleet Management (FM)

**Owner:** 1PWR Fleet (`fm.1pwrafrica.com`, EC2 `16.28.64.221`, Next.js + SQLite)
**Canonical data owned:** Vehicles, trips, GPS/employee locations, missions, loadout manifests.
**Source of truth for:** fleet + field-movement data.

Master ownership map: `nexus-portal/docs/CANONICAL_DATA_OWNERSHIP.md`.

## Authentication

All `/api/integrations/v1/*` endpoints require `X-Fleet-Integration-Key: <FLEET_INTEGRATION_API_KEY>`.
The key is provisioned in FM's `.env` and shared with PR + AM.

## Exposed APIs

| Method | Path | Purpose | Envelope | Consumers |
|--------|------|---------|----------|-----------|
| GET | `/api/integrations/v1/vehicles` | Vehicle registry (`?org=1pwr_lesotho&includeInactive=true`) | `{organizationId, count, vehicles[]}` | AM, PR |
| GET | `/api/integrations/v1/trips` | Trip list (`?limit=`) | `{count, trips[]}` | AM, HR |
| GET | `/api/integrations/v1/employee-locations/live` | Live employee locations | `{count, locations[]}` | HR, Nexus |
| GET | `/api/integrations/v1/vehicles/{id}/history` | Vehicle history | `{count, history[]}` | AM |
| GET | `/api/integrations/v1/missions` | Mission list | `{count, missions[]}` | HR, PR |
| GET | `/api/integrations/v1/missions/{id}` | Mission detail | `{...}` | HR, PR |
| POST | `/api/integrations/v1/works-plan-missions` | Draft mission from an issued Nexus works plan row (`sourceRef` `wp:<plan>:v<n>:<row>`, idempotent; switch `FLEET_WORKS_PLAN_MISSIONS=1`) | mission object + `created` | PREDICT (Nexus works plan) |
| GET | `/api/integrations/v1/works-plan-missions` | Works plan missions by `?sourceRef=` or `?sourcePrefix=` | JSON array | PREDICT |

`GET /api/integrations/v1/missions` returns a **JSON array** of missions (not an envelope). `GET ...?id={missionId}` returns one object or `null`.

Mission items include all legacy mission fields plus (additive): `approved_by`, `approved_by_id`, `approved_by_email`, `mission_approver_uid`, `mission_approver_email`, `created_by_email`, `created_by_firebase_uid`, `approved_at`, `fuel_budget`, `fuel_currency`, `fuel_disposition`, `fuel_calculator_derived`, `reapproval_required`, `fuel_reapproval_reason`, `trip_id`, `assigned_vehicle_id`, `assigned_vehicle_code`, `trip_vehicle_id`, `trip_vehicle_code`, `fuel_pr_id`, `fuel_pr_number`, `fuel_pr_status`, `fuel_pr_error`.

Fleet Hub may call PR (server-to-server) when an approved mission with calculator-derived fuel gets a trip and vehicle without edits requiring re-approval:

| Direction | Method | Path | Auth |
|-----------|--------|------|------|
| FM → PR | `POST` | `PR_FUEL_AUTO_CREATE_URL` or `{PR_API_BASE_URL}/api/integrations/v1/fuel-purchase-requests/auto` | `X-Fleet-Integration-Key: FLEET_INTEGRATION_API_KEY` |

Request body (JSON): `fleetMissionId`, `fleetTripId`, `organizationId`, `vehicleId`, `vehicleCode`, `amount`, `currency`, `fuelLiters`, `paymentMethod` (default `cash`), `status` (`APPROVED`), `approver` `{ id, name, email? }`, `mission_approver_uid`, `mission_approver_email`, `mission_created_by_id`, `mission_created_by_email`, `mission_created_by_firebase_uid`, `missionApprovedAt`, `source` (`fleet_hub_trip_creation`). Response `201` or idempotent `409` with `status` exactly `APPROVED`: `prId`, `prNumber`, `status`.
| GET/POST | `/api/integrations/v1/work-orders/{id}` + `/pr-links` | Work order ↔ PR link | `{...}` | PR |
| POST | `/api/integrations/v1/ehs-operators/written-offroad` | Mark D018 `written_offroad_result=pass` after EHS written test | `{found, operatorId, writtenOffroadResult}` | EHS |

Vehicle item shape: `fmVehicleId, organizationId, fleetCode, make, model, year, licensePlate, vin, engineNumber, status, prFirestoreId, updatedAt` (camelCase).

## Consumed from other repos

| From | API | Purpose |
|------|-----|---------|
| HR | `/api/departments` (X-API-Key) | Department dropdowns (replaces PR Firestore mirror) |
| PR | `prCatalogApi/api/sites` (X-API-Key) | Sites (replaces direct Firestore read) |

## Change management

- Additive field changes only; AM caches vehicle fields.
- FM pushes a vehicle mirror to PR's `referenceData_vehicles` (FM is the author).
- Secondment (2026-10, additive): `organizationId` is always the OWNER. A vehicle lent to another
  country carries `secondedToOrganizationId` (+ `secondedToOrganization {id,name}` in PR,
  `operatingOrganizationId` in the integrations API), `secondmentStart`, `secondmentExpectedReturn`
  (null = open-ended); all null when not seconded. `GET /api/integrations/v1/vehicles?org=X` returns
  vehicles owned by X or seconded to X; add `scope=owner` for owned-only.
- New integration endpoints: register here + in the master ownership map.

## Nexus SSO (centralized auth)

Nexus (`nexus.1pwrafrica.com`) is the IdP. `AuthGate` (`Providers.tsx`)
redirects unauthenticated users to
`/sso/authorize?tool=fm&redirect_uri=https://fm.1pwrafrica.com/sso`;
`src/app/sso/page.tsx` consumes `?sso_token=` via `signInWithCustomToken`
(same `pr-system-4ea55` project). **Emergency fallback:**
`/login?fallback=1` (Firebase email/password). Full flow + outage procedure:
`nexus-portal/docs/NEXUS_AUTH_RUNBOOK.md`.
