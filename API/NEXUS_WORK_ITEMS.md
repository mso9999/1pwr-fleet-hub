# Nexus My Work feed — `GET /api/nexus/v1/work-items`

Read-only feed of the caller's open mission obligations, consumed only by the Nexus
`getWorkspaceV1` / `getWorkspaceQueueV1` facade. Contract: `WorkItem` schemaVersion 1 in
nexus-portal `packages/nexus-contracts/index.ts`; design in office-infra
`docs/nexus-overhaul/03-contracts.md` §1.

## Auth

`Authorization: Bearer <Firebase ID token>` for project `pr-system-4ea55` (the caller's own
Nexus token, forwarded by the facade). Verified like every Fleet route (firebase-admin, then
Google JWKS; Nexus `systemAccess.fm.enabled === false` is refused), but resolved with
`verifyFleetReadUser`: the caller must already have an active `users` row. Unlike
`verifyFleetUser`, this route never auto-provisions or links a user row.

| Status | Meaning |
|---|---|
| 401 | No or invalid token, or no Fleet user for this Firebase UID |
| 403 | User deactivated or Fleet access disabled in Nexus |
| 400 | Unknown query parameter, or `countryCode` matches no organization |

## Query

Only `countryCode` (ISO-2, optional). Without it the caller's home organization is used.
View, search, sort and paging are applied by Nexus, not here.

## What is returned

Same membership as the `/vehicle-requests` tiles (built on `buildMissionTileGroups`):

| kind | When | stateClass |
|---|---|---|
| `mission_approval` | Pending mission in an org where `canApproveMissionRequests` is true | open |
| `vehicle_allocation` | Approved, active mission with a trip but no physical vehicle, where `canAllocateFleetVehicleForOrg` is true | open |
| `my_mission_request` | Caller's own mission awaiting decision (pending / revision requested) | waiting |
| `create_trip` | Caller's own approved mission without a trip | open |

A mission qualifying twice is listed once, in the order above. `dueAt` is the departure date
(UTC midnight); `destination` is `{toolId:'fm', destinationId:'mission', recordId}` which Nexus
maps to `/vehicle-requests?mission=<id>`.

Response: `{schemaVersion:1, source:'fm', asOf, effectiveScope, counts, items, total, truncated, nextCursor:null}`.
At most 500 items; `truncated:true` and the full `total` when more exist. `Cache-Control: no-store`.

## Tests

`npm run test:nexus-work-items` (pure mapping). Pending: live contract test with a real token.
