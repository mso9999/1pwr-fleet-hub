# Unclosed trips and missions: reminders, then archive

Trips and approved missions that nobody closes out after their planned end are chased by email and, as a last step, **archived**. Nothing is ever deleted.

**Status: installed disabled.** The code ships with the app, but no schedule is installed, the GitHub cron is commented out, and the archive step is off by default. Enabling any of it needs Matt's OK at deploy.

## What counts as "not closed out"

| Item | Open when | Planned end |
|---|---|---|
| Trip | `checkin_at` empty, trip lifecycle `active`, mission (if any) still `active` | trip `expected_return_at`, else mission `return_date`, else mission/trip departure date, else checkout day |
| Mission with no trip | approved, lifecycle `active`, status not completed/cancelled/rejected/expired, `trip_id` empty, and no active or checked-in trip of its own | mission `return_date`, else `departure_date` |

A mission that has a trip is covered through that trip, so it is never counted twice. A mission whose trip was checked in is closed out. Missions already cleared by the existing "no trip in 14 days" job (`expired_no_trip`) are closed out.

Check-in needs the trip to have departed (PR #18). So a trip that never departed is closed out with **Start trip** or **Cancel trip (did not travel)**.

## Schedule

Calendar days (UTC days, like the other stale jobs), counted from the planned end:

| Stage | Due when | Needs |
|---|---|---|
| 1st reminder | end + 3 days | |
| 2nd reminder (fleet management copied) | end + 10 days **and** 7 days after the 1st was delivered | 1st reminder delivered |
| Archive | end + 21 days **and** 11 days after the 2nd was delivered | 2nd reminder delivered, `FM_UNCLOSED_ARCHIVE_ENABLED=1` |

- At most one stage per item per run. Items already overdue when this ships get the 1st reminder on the first run and then follow the same gaps, so nobody is archived without two delivered reminders and the full gaps.
- A reminder counts only when `sendMail` returned ok for at least one recipient. WhatsApp group reminders are sent alongside email when enabled, but a WhatsApp post never counts as delivered on its own (so a WhatsApp-only post while SMTP is missing or every email fails does not advance the reminder or archive stage), and a skipped WhatsApp result such as WA_BRIDGE_DRY_RUN=1 is never counted as sent. Without `FM_SMTP_*` nothing is recorded as sent ("not delivered" is logged) and nothing is ever archived. A failed send is retried on the next run.
- At most `FM_UNCLOSED_MAX_PER_RUN` items per run (archive first, then 2nd reminders, then 1st; most overdue first). The rest wait for the next day.
- **Reactivate** (fleet management) restores the previous status, clears the reminders and restarts the 3/10/21-day clock from that day, so the item is not archived again at once.
- Running twice on the same day does nothing the second time.

## Who is emailed

One digest per person per run, listing reference, destination, planned end, days overdue, what to do and the archive date, with a link to the Requests dashboard.

- Trip: the mission's requester, the person who created the trip, and the trip's driver (from the EHS approved-drivers register).
- Mission with no trip: the requester.
- 2nd reminder and archive notice: fleet leads of the item's organization are copied (the `fleet_lead` role for that organization and fleet-lead scope grants). No fallback to other countries.
- Language: Benin (BJ) items in French, everything else English (the user's language is only stored in their browser).

Audit entries (`record_mutation_log`, system actor): `unclosed_reminder` (stage, delivered or not, recipient **count**, never addresses), `unclosed_archive` (reason, timestamps, recipient count, delivery result; flags a departed trip that was never checked in; states the vehicle status was not changed), `unclosed_restore`.

## Departed trips that never returned

Trips that have already departed (`departed_at` set) and never checked back in are **never auto-archived**. They still receive the 1st and 2nd reminders (email and WhatsApp) and remain open for fleet management follow-up. Only unstarted/non-departed trips and approved missions with no trip are eligible for auto-archiving.

## Settings (server `.env`)

| Variable | Default | |
|---|---|---|
| `FM_SMTP_HOST`, `FM_SMTP_PORT`, `FM_SMTP_USER`, `FM_SMTP_PASSWORD`, `FM_SMTP_FROM` | none | Required for any reminder. Without them nothing is sent or archived. |
| `FM_UNCLOSED_ARCHIVE_ENABLED` | off | `1` allows the archive step (non-departed trips and no-trip missions only). Off: the job only reminds. |
| `FM_UNCLOSED_WA_ENABLED` | `1` (on) | Both email and WhatsApp reminders are enabled by default. Set `0` to disable WhatsApp reminders (uses `WA_BRIDGE_URL`, `WA_BRIDGE_SECRET`, and `WA_BRIDGE_GROUP_JID_BY_ORG`/`WA_BRIDGE_GROUP_JID`). |
| `FM_UNCLOSED_REMIND1_DAYS` | 3 | |
| `FM_UNCLOSED_REMIND2_DAYS` | 10 | |
| `FM_UNCLOSED_ARCHIVE_DAYS` | 21 | |
| `FM_UNCLOSED_REMIND_GAP_DAYS` | 7 | minimum days after the 1st reminder |
| `FM_UNCLOSED_ARCHIVE_GAP_DAYS` | 11 | minimum days after the 2nd reminder |
| `FM_UNCLOSED_MAX_PER_RUN` | 50 | |
| `FLEET_PUBLIC_BASE_URL` | `https://fm.1pwrafrica.com` | link in the emails |
| `DRAFT_CLEANUP_SECRET` | existing | `X-API-Key` for the endpoint (same secret as the stale-approval job) |

## Endpoint

`POST /api/sync/unclosed-archive[?dryRun=1]`, header `X-API-Key: <DRAFT_CLEANUP_SECRET>` (or a signed-in fleet management / admin user). `dryRun=1` sends nothing and changes nothing. The response lists counts by stage, kind and country and one row per item (reference, stage, days overdue, recipient count). No addresses.

## Dry run from the command line

```bash
npm run unclosed:dry-run                                 # app database (DB_PATH), opened read-only
npm run unclosed:dry-run -- --db /path/to/copy.db        # another database file, read-only
npm run unclosed:run -- --apply                          # real run (needs FM_SMTP_*; archiving needs FM_UNCLOSED_ARCHIVE_ENABLED=1)
```

`unclosed:dry-run` is read-only by default; `--apply` is required to send or archive. The report lists counts by stage and country and one line per reference with stage and days overdue. It prints no names, addresses or phone numbers.

Against a production database without opening it for writing, export the candidate rows with the documented read-only SELECT and decide the stages offline:

```bash
npm run --silent unclosed:dry-run -- --print-query --pre-migration > /tmp/unclosed.sql   # before this release is deployed (no ref/unclosed columns)
npm run --silent unclosed:dry-run -- --print-query                > /tmp/unclosed.sql   # after it is deployed
sqlite3 -readonly -json /path/to/fleet-hub.db < /tmp/unclosed.sql > /tmp/rows.json
npm run unclosed:dry-run -- --rows-json /tmp/rows.json
```

The exported rows hold references, ids, dates and reminder timestamps only.

## Turning it on (at deploy, with Matt's OK)

1. Put `FM_SMTP_*` and, when archiving should start, `FM_UNCLOSED_ARCHIVE_ENABLED=1` in the server `.env`. Start with reminders only.
2. Run `.github/workflows/unclosed-archive.yml` manually with *Dry run* ticked and read the summary.
3. Uncomment the `schedule:` block in that workflow (or install the systemd timer / crontab line in `deployment/unclosed-archive/`, marked "install disabled").

To stop: re-comment the schedule (or `systemctl disable --now unclosed-archive.timer`), and/or unset `FM_UNCLOSED_ARCHIVE_ENABLED`.

## Cancel trip (did not travel)

`POST /api/trips/{id}/cancel` with `{ reason?, closeMission? }`. Only while the trip has not departed and is not checked in. Allowed: fleet management for the trip's organization (manager, admin, fleet lead, superadmin), the mission's requester, the person who created the trip (this covers passengers who create trips), and the trip's driver; everyone else gets 403. The trip stays on record as `cancelled`. With `closeMission` (default true) the mission is withdrawn too and its reservation released, like a requester withdrawal. The button shows on Trips and on the Needs close-out tile, only for users the server says may cancel.

## Needs close-out tile

On `/vehicle-requests`: trips and missions past their planned end, most overdue first, with the reference, days overdue, the reminder stage (no reminder sent yet / 1st reminder sent / 2nd reminder sent, archives in N days) and the next action the user may take (Start trip, Check in, Cancel trip (did not travel), Create the trip). The data comes from `GET /api/missions` (`unclosed_*` fields), which uses the same candidate query and the same pure stage function (`src/lib/unclosed-archive.ts`) as the job. Archived rows appear under **Expired / deferred** with a Reactivate button for fleet management.

## Code map

`src/lib/unclosed-archive.ts` policy (pure) · `unclosed-candidates.ts` the SELECT · `unclosed-plan.ts` due items and dry-run report · `unclosed-archive-job.ts` the job · `unclosed-actions.ts` archive / restore · `unclosed-email.ts` digest text · `unclosed-annotate.ts` list-endpoint fields · `trip-cancel.ts` cancel action · tests `npm run test:unclosed-archive`, `test:unclosed-tile`, `test:trip-cancel`.
