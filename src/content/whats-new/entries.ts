/**
 * What's New folio — versioned with the code.
 *
 * RULE (see docs/WHATS_NEW_PRIMER.md):
 *   Any commit that introduces a NOVEL feature or RECONFIGURES an existing
 *   feature MUST add a new entry to this file in the same commit. The login
 *   popup will then automatically surface it to users who haven't seen it.
 *
 * Entry shape:
 *   - slug:          stable, unique, kebab-case. Never rename — it's the
 *                     per-user dismiss key (whats_new_seen.entry_slug).
 *   - title:         short headline.
 *   - summary:       one-line description for the popup list + archive index.
 *   - pages:         one or more { title, bodyMd } pages. Multi-page is fine
 *                     for bigger changes. bodyMd is rendered as markdown
 *                     (headings, lists, bold, links, code).
 *   - category:      "feature" | "reconfigure" | "fix"
 *   - audience:       "all" | "admin" | "fleet_lead" | "manager" | "driver"
 *                     (filters who sees the popup; archive shows all)
 *   - effectiveAt:    ISO 8601 date the entry became live (ship date).
 *   - appVersion:     optional package.json version at ship time.
 *   - commitSha:      optional short SHA of the shipping commit.
 *   - archived:       when true, the entry stays in the archive but no longer
 *                     pops at login (use for superseded/older items so new
 *                     users don't get a huge dump on first login).
 *
 * Ordering: newest first by effectiveAt. The popup surfaces un-seen,
 * non-archived entries matching the user's audience, newest first.
 */

export type WhatsNewCategory = "feature" | "reconfigure" | "fix";
export type WhatsNewAudience = "all" | "admin" | "fleet_lead" | "manager" | "driver";

export interface WhatsNewPage {
  title: string;
  bodyMd: string;
}

export interface WhatsNewEntry {
  slug: string;
  title: string;
  summary: string;
  pages: WhatsNewPage[];
  category: WhatsNewCategory;
  audience: WhatsNewAudience;
  effectiveAt: string;
  appVersion?: string;
  commitSha?: string;
  archived?: boolean;
}

export const WHATS_NEW_ENTRIES: WhatsNewEntry[] = [
  {
    slug: "requester-approved-mission-trip-picker",
    title: "Requesters can see their approved missions when creating a trip",
    summary: "Approved, active missions with no open trip now appear for the person who requested them.",
    category: "fix",
    audience: "all",
    effectiveAt: "2026-12-23",
    pages: [{
      title: "Approved mission missing from Create trip",
      bodyMd: "A mission requester could see their approved mission on Missions but get **No eligible missions** under **Trips → Create Trip**. This is fixed. After signing in again, an approved, active mission without an open trip is available to its requester. The existing passenger, designated-driver and Fleet permissions still apply.",
    }],
  },
  {
    slug: "b-permit-on-trip-checklist",
    title: "B permit on the trip checklist",
    summary: "Each vehicle's Lesotho B permit is now recorded, shown on the departing checklist, and checked before departure.",
    pages: [
      {
        title: "What changed",
        bodyMd: [
          "- **Vehicle page:** record the **B permit number** and **valid until** date from the paper permit (Edit vehicle).",
          "- **Departing checklist:** a *Vehicle documents* panel shows the B permit and registration disc for the selected vehicle. Red means expired: **do not depart**.",
          "- **Departure:** a vehicle whose B permit has expired cannot start a trip (no override). If the permit runs out before the return date, a manager or PR approver must override with a reason.",
          "- **Dashboard:** alerts at 60 days, 30 days and on expiry.",
          "",
          "Until a vehicle's permit is recorded, the checklist shows **NOT ON FILE**. Please check the paper permit and record it.",
        ].join("\n"),
      },
    ],
    category: "feature",
    audience: "all",
    effectiveAt: "2026-12-18",
  },
  {
    slug: "fleet-triage-sign-in",
    title: "Start with the Fleet recovery queue",
    summary: "Fleet leads see their country’s down vehicles and next steps when opening the dashboard after signing in.",
    category: "feature",
    audience: "fleet_lead",
    effectiveAt: "2026-12-18",
    pages: [{
      title: "Work the queue",
      bodyMd: "Open Fleet Triage to review the lowest documented repair costs and any current SITREP recommendations. Use the links on the prompt to complete a diagnosis, check an existing PR, or request a missing price. If there are no down vehicles, nothing pops up. Not now dismisses the prompt for this sign-in; it does not complete triage.",
    }],
  },
  {
    slug: "fuel-request-follows-the-trip",
    title: "Fuel requests follow the trip",
    summary:
      "Raise the fuel request after the trip exists and a vehicle is assigned. The request in the PR system points at that trip.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-11-05",
    appVersion: "0.4.10",
    pages: [
      {
        title: "The sequence",
        bodyMd:
          "1. On the mission, the fuel calculator prices the route.\n2. After approval, **create the trip**.\n3. Fleet **assigns the vehicle**. The budget is recalculated for that vehicle.\n4. **Raise fuel request** on Vehicle requests, or on the trip. It opens the PR system with the budget filled in.\n\nThe purchase request stores the trip, and the PR page links back to it. Until the trip and the vehicle exist, the button is Create the trip, or a note that fleet still has to assign the vehicle.",
      },
    ],
  },
  {
    slug: "roster-picker-for-names",
    title: "Names on missions and trips come from the roster",
    summary:
      "People on a mission and the driver and passengers on a trip are selected from searchable directories. Free-text names are no longer accepted.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-10-21",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- When you create a **mission**, pick everyone travelling from the HR directory. Search by name, email, or employee ID. Crew size is the number you select.\n- When you create a **trip**, pick the **driver** from the EHS approved-drivers register, and pick the people on the trip from the HR directory. The list is pre-filled from the mission when available.\n- Free-text name fields are gone. Names are always linked to a roster record.",
      },
    ],
  },
  {
    slug: "vehicle-request-already-open",
    title: "A mission with a vehicle request asks before you file another",
    summary:
      "Pick a mission that already has a vehicle request and Fleet Hub shows it. Fix it, replace it, or confirm a separate request.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-10-06",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- In **Driver logistics request**, picking a mission that already has a vehicle request shows that request: who filed it, when, and whether fleet has put a vehicle on it.\n- **Resume and fix this request** loads your request into the form. Saving updates it. You can change your own request until fleet allocates a vehicle.\n- **Cancel it and submit this instead** cancels the request that is still waiting and files yours. Use it if you started over because something went wrong.\n- **This is a separate request** files a second request beside the first. Say why, for example a second vehicle for the crew.\n- A request that already has a vehicle cannot be replaced by starting over. Ask fleet if it needs to change.\n- After you submit, a green line confirms the request went through.",
      },
    ],
  },
  {
    slug: "unallocated-requests-cancelled",
    title: "Unallocated vehicle requests are cancelled after 14 days",
    summary:
      "A request on an approved mission that still has no vehicle is warned at 7 days and cancelled at 14. Requests left behind on a cleared mission are cancelled straight away.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-10-06",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- A vehicle request on an **approved** mission that still has no vehicle gets an email after **7 days**. If it is still unallocated after **14 days**, it is cancelled. The requestor and the fleet lead both get the email.\n- A request already past 14 days gets the warning first and is cancelled on the next daily check.\n- When a mission is cleared because no trip was created, its open vehicle requests are cancelled at the same time. Requests stranded on missions that were already cleared, cancelled, or rejected are cancelled on the next check.\n- Missions still waiting for approval, and missions that management deferred, are not affected.",
      },
    ],
  },
  {
    slug: "mission-route-map",
    title: "Missions show the road on a map",
    summary:
      "Create a mission from a map: origin, destination, round trip, and stops. Approved missions stay in their own list.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-10-06",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- **New mission** opens a map. Search a site for the origin and the destination, or click the map to drop a pin.\n- Tick **Round trip** to return to the origin. For any other trip, add stops between the origin and the destination. The road line and distance update as you edit.\n- The same map is on the mission while it waits for approval and on **Approved missions** after it is approved.\n- A site with no GPS is named under the map. Set coordinates in Admin so that stop can join the line.\n- **Approved missions** is the open list of approved missions that do not have a trip yet. The table chip **Approved requests** is the logistics queue, not that list.",
      },
    ],
  },
  {
    slug: "capacity-arbitration-after-fleet-shortage",
    title: "Management arbitrates a day only after fleet reports no vehicle left",
    summary:
      "Defer and Cancel stay hidden until the fleet lead reports a departure date with nothing left to allocate.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-09-29",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- On **Vehicle requests**, the **Fleet lead: allocate vehicles** card has **No vehicle left for this date** once a mission has a planned trip.\n- That report opens **Management: capacity arbitration** for that departure date. Management defers or cancels the missions that cannot go. Fleet lead cannot choose who loses the slot.\n- Until fleet reports a shortage, approved missions with no trip stay on **Next: requestor creates the trip**. Defer and Cancel are not offered there.\n- Fleet can **Withdraw report** when a vehicle can be allocated again.",
      },
    ],
  },
  {
    slug: "approved-missions-no-trip-cleared",
    title: "Approved missions with no trip are cleared after 14 days",
    summary:
      "Create the trip within 14 days of approval. Requestors get reminders at 7, 3 and 1 day left.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-09-28",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- After a mission is approved, the requestor or designated driver creates the planned trip on **Trips**.\n- If there is still no trip, the requestor gets email reminders with **7, 3 and 1 day left**. At **14 days after approval** the mission is cleared from the lists. Submit a new mission if the trip is still needed.\n- Missions already past 14 days get one final notice first and are cleared on the next daily check.\n- Missions not using a company vehicle are not affected.\n- The **Next: requestor creates the trip** card on Vehicle requests is now collapsed by default. Click it to see the missions and their clear-by dates.",
      },
    ],
  },
  {
    slug: "mission-fuel-pr-deployment-budget",
    title: "Raise a fuel PR straight from an approved mission",
    summary:
      "Approved missions get Raise fuel PR and Open deployment budget buttons. Both open the PR system pre-filled, and the PR shows back on the mission.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-09-28",
    appVersion: "0.4.10",
    pages: [
      {
        title: "How it works",
        bodyMd:
          "- On **Vehicle requests**, the new **Fuel funding for approved missions** card lists approved missions. The mission creator sees their own. Fleet lead, managers and admins see all.\n- **Raise fuel PR** opens the PR system with expense type Fuel, the Fleet Hub budget, currency, site and required date filled in. You pick the department and project category, then submit.\n- **Open deployment budget** opens the PR-system deployment budget wizard with the mission's dates, party and fuel filled in.\n- **Funded by** switches between an own fuel PR and the deployment budget.\n- Linked PRs appear on the card with their number and status. Status refreshes hourly, or press **Check PR status**.",
      },
    ],
  },
  {
    slug: "mission-fuel-budget-automatic",
    title: "Mission fuel budgets now fill in automatically",
    summary:
      "Every company-vehicle mission gets km, litres and a money budget without extra typing. Approvers see it on the mission card.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-09-28",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- The **Fuel budget** panel on the mission form calculates as soon as the route and vehicle type are filled in.\n- Before a vehicle is reserved, economy is the **average for the required vehicle type**. When fleet reserves a vehicle, the budget is **recalculated for that vehicle**.\n- Pump price defaults per country: **Lesotho 24 LSL/L**, **Zambia K26.86/L** (ERB diesel, Sept 2026), **Benin 750 F CFA/L** (gasoil). Admins can change them in Admin → Fuel budget defaults.\n- Approvers see **Fuel budget** on the pending mission card.",
      },
      {
        title: "Fixed",
        bodyMd:
          "Sites with blank GPS in the PR reference list were read as 0,0, so some routes came out as 0 km. They now fall back to the known site location.",
      },
    ],
  },
  {
    slug: "fuel-calculator-excel-budget",
    title: "Fuel calculator (Excel budget) on missions",
    summary:
      "Price a trip with the same formula as the Travel Fuel Budget spreadsheet — litres, cost, and budget = cost × safety factor (LS default 2).",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-09-25",
    appVersion: "0.4.10",
    pages: [
      {
        title: "Where to find it",
        bodyMd:
          "- Sidebar → **Fuel calculator** for a standalone estimate.\n- **Missions** → create mission → **Fuel budget** panel (saved on the mission).\n- Admin → **Fuel budget defaults** (currency, safety factor, optional default pump price).",
      },
      {
        title: "How distance works",
        bodyMd:
          "Road distance uses OSRM when available. If a leg has no route, we use straight-line × **1.4** and label it **estimated**. That 1.4 is not the money safety factor.",
      },
      {
        title: "Fuel PR vs deployment budget",
        bodyMd:
          "Choose **Request a fuel PR** or **Included in a deployment budget** on the mission. We store the choice; creating the PR / opening the deployment-budget wizard is a later step.",
      },
    ],
  },
  {
    slug: "fm-app-quiz-driver-gate",
    title: "FM app quiz required for approved drivers",
    summary:
      "To be designated on a logistics request or driver checklist, you must pass the Fleet Hub app-use quiz (mission → trip → allocate → checklist).",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-09-23",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "EHS compliance still covers licence, assessments, and attestation. **Additionally**, operators must pass the **FM app quiz** before they appear as Ready for on-road designation.\n\n- Take it at **FM app quiz** in the sidebar (`/fm-quiz`).\n- Pass mark: **80%**. Retake until you pass.\n- Existing drivers are **not** grandfathered — pass once, then you stay cleared until we introduce re-certification.",
      },
      {
        title: "Who owns each step (reminder)",
        bodyMd:
          "1. Requestor creates the mission.\n2. PM approves the mission.\n3. Requestor/driver creates the trip.\n4. Fleet lead allocates the vehicle.\n5. Driver completes the departing checklist.\n\nThe quiz checks that you know this flow.",
      },
      {
        title: "WhatsApp note for requestors",
        bodyMd:
          "Pasteable:\n\n*Fleet Hub — driver designation*\nTo be named as the designated driver on a logistics request (or picked on the departing checklist), you must pass the *FM app quiz* in Fleet Hub (sidebar → FM app quiz). Pass mark 80%. Existing drivers are not grandfathered — take it once, then you’re clear.",
      },
    ],
  },
  {
    slug: "mission-next-owner-trip-then-allocate",
    title: "Who acts next on a mission is now named",
    summary:
      "After approval, the requestor creates the trip; then the fleet lead allocates. Request details no longer looks like the allocate step.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-09-23",
    appVersion: "0.4.10",
    pages: [
      {
        title: "Clear ownership",
        bodyMd:
          "Missions follow a fixed order with a **named next owner** on Missions and Request details:\n\n1. **Mission approver (PM)** — approve the trip plan (not the fleet lead).\n2. **Requestor / designated driver** — create the planned trip on **Trips**.\n3. **Fleet lead** — allocate a pool vehicle (only after the trip exists).\n4. **Driver** — checklist and depart.\n\nThe orange **Approve** on Request details is for the logistics request line — it does **not** assign a vehicle.",
      },
      {
        title: "What you will see",
        bodyMd:
          "- Amber card **Next: requestor creates the trip** for approved missions with no trip yet.\n- Green card **Fleet lead: allocate vehicles** only when a trip already exists.\n- A **Next owner** banner on Request details and mission cards with a deep link to the right action.",
      },
    ],
  },
  {
    slug: "stale-work-order-nudges",
    title: "Stalled work orders now nudge the fleet team",
    summary:
      "Open work orders with no movement for 3+ days trigger a weekday-morning prompt: an email to the assignee, a digest to fleet supervisors, and a summary in the fleet WhatsApp group.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-09-17",
    appVersion: "0.4.10",
    pages: [
      {
        title: "How it works",
        bodyMd:
          "- A work order counts as **stalled** when nothing has moved for 3+ days: no status change, no progress update, no labour line, no PR/PO link.\n- Weekday mornings (07:30), the assignee gets an email listing their stalled jobs; fleet supervisors get a digest; the fleet WhatsApp group gets a summary.\n- **To clear a stall**: post an update, log labour, or advance the status on the work order.",
      },
      {
        title: "Why",
        bodyMd:
          "A stalled work order usually means a stalled vehicle. Movement on the record keeps repairs visible, keeps the per-vehicle effort and cost data honest, and catches jobs that would otherwise sit for weeks.",
      },
    ],
  },
  {
    slug: "work-order-numbers-failure-record",
    title: "Work orders get human numbers and a structured failure record",
    summary:
      "Every work order now has a readable number (WO-LS-2026-00042) plus three guided fields — Symptom, Diagnosis / root cause, Intervention — so repair data is accurate enough to rank vehicles and spot failure patterns.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-09-17",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- **Human numbers**: every work order is numbered at creation (e.g. `WO-LS-2026-00042`), shown on the list, the detail panel, and the PR system's work-order picker. Existing work orders were backfilled in creation order.\n- **Structured failure record**: each job carries **Symptom** (what was observed — required for corrective work), **Diagnosis / root cause**, and **Intervention** (work performed), editable on the work-order detail panel.\n- **In-form guides** next to each field show good and bad examples so the fields don't get conflated.",
      },
      {
        title: "Getting it right",
        bodyMd:
          "- **Symptom** = what was observed: “temperature gauge in the red after 20 min”, “grinding noise when braking”. Not a fix (“replace clutch”) and not a guessed cause.\n- **Diagnosis** = the confirmed cause: “water pump bearing failed — coolant at the weep hole”. “Overheating” is a symptom, not a diagnosis.\n- **Intervention** = what was done: “replaced water pump, bled system, road-tested 15 min”.\n\nAccurate failure records are what make per-vehicle cost and reliability ranking possible.",
      },
    ],
  },
  {
    slug: "wo-labor-gate-and-pr-linkage",
    title: "Work orders now anchor vehicle repair cost: PR gate + labour capture",
    summary:
      "Vehicle parts/service PRs in the PR system must reference a Fleet Hub work order before they can reach an approver, and a work order can only be completed with logged labour — together they build the per-vehicle effort + cost record.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-08-21",
    appVersion: "0.4.10",
    pages: [
      {
        title: "The loop",
        bodyMd:
          "- **PR system → FM**: vehicle parts/service PRs (expense code 4) require a linked Fleet Hub work order at creation, and the link is re-validated before the PR can move to approval. No logged maintenance need → no parts. Fuel (11) and consumable fluids (4F) are exempt.\n- **FM → completion**: a work order can only be marked **completed** with at least one labour line (worker + hours). Third-party repairs are exempt — set Repair location to 3rd-party and capture the quote/invoice instead.\n- **Link-back is automatic**: creating the PR registers it on the work order (needs-parts → PR submitted), so the WO carries the procurement trail.",
      },
      {
        title: "Why",
        bodyMd:
          "This is the data foundation for ranking vehicles by effort and cost to keep operational — and for retirement thresholds. Every substantial repair now traces to a documented issue (inspection finding or ticket), with parts cost from the PR and labour from the WO log.\n\n**If a PR is blocked**: log the maintenance need in Fleet Hub first (Work orders → New Work Order), then pick it on the PR form.",
      },
    ],
  },
  {
    slug: "automatic-only-driver-derate",
    title: "Automatic-only (AT) derate for driver authorizations",
    summary:
      "EHS can derate a driving authorization to Automatic only when the road test was done in an automatic — the grant then holds only for vehicles recorded as automatic, enforced at the departing checklist and trip checkout.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-08-20",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- EHS → Approved drivers → **Authorizations (D018)**: driving categories now have a **Transmission scope** — *Any transmission* (full grant) or *Automatic only* (derated).\n- An **Automatic only** driver is valid **only for vehicles recorded as automatic**. Manual vehicles — and vehicles with no transmission recorded — block the pairing.\n- Driver pickers badge AT-only drivers (**AT only**) and grey them out with the reason when the selected vehicle isn't a recorded automatic.\n- The departing driver checklist and trip checkout both enforce the rule server-side, and the trip record snapshots the driver scope + vehicle transmission for the audit trail.",
      },
      {
        title: "What you need to do",
        bodyMd:
          "- **Fleet**: keep each vehicle's **Transmission** field current (vehicle page → Edit, or when adding a vehicle). An AT-only driver cannot depart in a vehicle whose transmission is blank — the block is deliberate, so the data stays honest.\n- **EHS**: set *Automatic only* when the road test was done in an automatic; lift it with one re-save after a manual road test (audit-logged like any authorization change).\n- Vehicle transmissions are also shared with the AM register automatically (additive field on the vehicles integration feed).",
      },
    ],
  },
  {
    slug: "mission-approval-notifications",
    title: "Approvers are notified the moment a mission is submitted",
    summary:
      "Mission submissions now email the mission-approver cohort and post to the 1PWR LS - DPO WhatsApp group within seconds — no more silent pending queue. A hands-on approver tutorial is also available.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-08-18",
    appVersion: "0.4.10",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "- Creating, submitting, or resubmitting a mission instantly **emails the mission approvers** (Tumelo and Kopano for Lesotho; Matt globally) with the route, dates, requester, and a review link.\n- The same event **posts to the 1PWR LS - DPO WhatsApp group** so management sees submissions in chat.\n- Every notification — sent, skipped, or failed — is written to the mission's audit log (`approval_notify`), so “was anyone notified?” is always answerable.",
      },
      {
        title: "For approvers",
        bodyMd:
          "- Approving still happens in Fleet Hub: **Requests → Missions pending management approval** → open the mission → **Approve**, **Revise & resubmit**, or **Reject** (with a reason).\n- New to approving? The tutorial menu now has a hands-on **“Approve a mission (approvers)”** track — pinned to the top for accounts with the approver grant — that seeds a safe practice mission you can actually approve or reject.",
      },
    ],
  },
  {
    slug: "mission-trip-allocation-checklist-progression",
    title: "Mission-to-departure steps now follow the operational sequence",
    summary:
      "Trips are created only after PM approval, Fleet allocates the vehicle to the planned trip, and a trip-linked checklist is mandatory before departure.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-07-28",
    appVersion: "0.4.9",
    pages: [
      {
        title: "The required progression",
        bodyMd:
          "The workflow is now **mission submitted → PM approval → trip created → Fleet vehicle allocation → trip checklist → departure**. Creating a planned trip no longer marks a vehicle as deployed. Fleet allocation is unavailable until the approved mission has a trip, and the vehicle changes to **deployed** only when departure is recorded.",
      },
      {
        title: "Inspection and checklist controls",
        bodyMd:
          "For a destination outside **50 km from HQ**, Fleet must use a vehicle with a passing detailed mechanical inspection newer than that vehicle's last deployment (or record an authorized, auditable override). The departing checklist must be linked to the **exact trip** and cannot be skipped at departure.",
      },
    ],
  },
  {
    slug: "repairs-pipeline-and-pr-status",
    title: "Repairs pipeline board, live PR status, and parts you can actually edit",
    summary:
      "Work orders get a kanban Board view, PR/PO links show the live PR approval status with an Open-in-PR link, parts can be added/removed inline, and closing a work order now prompts for its closing inspection.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-07-03",
    appVersion: "0.4.8",
    pages: [
      {
        title: "What changed on the repairs side",
        bodyMd:
          "- **Board view** on the Work orders page — toggle List / Board to see repairs grouped by status (submitted → queued → in-progress → needs-parts → pr-submitted → awaiting-parts → completed → closed). Click any card to open the detail.\n- **Live PR status** on each PR/PO link — the Firestore-synced approval status and approved amount from the PR system now show next to each link, with an **Open in PR →** deep link.\n- **Parts add/remove** — a **+ Add part** form on the work order detail lets fleet add part lines (description, qty, unit cost, supplier, PR status, ETA) and remove them; `parts_cost` and `total_cost` recalculate automatically.\n- **Closing inspection** — transitioning a work order to **Closed** now prompts you to pick a recent inspection for the vehicle (the API already required it; the UI didn't)."
      },
      {
        title: "Where it shows up elsewhere",
        bodyMd:
          "- The **Dashboard** Open Work Orders card now includes a *Pipeline by status* row of clickable pills that filter the work orders page.\n- The **Triage** table now has a **Status** column so you can see where each open repair sits in the pipeline without opening it."
      }
    ]
  },
  {
    slug: "alternate-transport-trips",
    title: "Trips can now be lodged for public, third-party, and personal transport",
    summary:
      "Missions pick one of four transport modes. Non-company modes lodge a trip against a sentinel vehicle (no reserved vehicle needed) so HR/deployment tracking still works. Day-of mode switches need management approval.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-07-03",
    appVersion: "0.4.8",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "Before, a mission was either *company vehicle* or *public transport* (a checkbox), and the trip checkout UI still required a reserved vehicle — so public-transport missions couldn't actually be checked out through the normal flow. Now there are **four explicit transport modes**:\n\n- **Company vehicle** (default)\n- **Public transport** (taxi / bus)\n- **Third-party / hired transport**\n- **Personal vehicle** (reimbursement is separate)\n\nNon-company missions lodge a trip against a per-org **sentinel vehicle** (`PUBLIC-TRANSPORT` / `THIRD-PARTY` / `PERSONAL-VEHICLE`) so the trip record exists for HR/deployment tracking, with no reserved vehicle required."
      },
      {
        title: "Day-of mode switch",
        bodyMd:
          "When an approved mission reaches departure day with no vehicle available (or the reserved vehicle is in repairs), the mission's expanded card has an **Alternate transport** panel:\n\n1. Pick a mode (public / third-party / personal) and write a reason (≥20 chars).\n2. Submit the request — it's recorded as `pending`.\n3. A management approver reviews it on the same panel and **Approve** or **Reject**.\n4. On approval, the mission's transport mode updates and the trip can be lodged.\n\nAt checkout, non-company missions skip ODO and vehicle fields and show a banner explaining the sentinel vehicle."
      }
    ]
  },
  {
    slug: "loadout-manifest-gate",
    title: "Missions moving assets now require an AM loadout manifest before checkout",
    summary:
      "Missions have a new 'Assets / equipment being moved' flag. When checked, trip checkout is blocked until at least one AM loadout manifest is linked to the mission.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-07-03",
    appVersion: "0.4.8",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "Asset movement used to be inferred from free-text *Loadout / equipment* notes — nothing enforced that a packing list actually existed in Asset Management before the vehicle left. Now it's explicit:\n\n- The mission create form has an **Assets / equipment being moved** checkbox.\n- When checked, the mission's expanded card shows an **AM loadout manifest** linker — paste the manifest document id from [AM](https://am.1pwrafrica.com/loadout) to attach it.\n- Trip checkout's readiness panel adds a **Loadout manifest (assets moved)** gate that blocks until at least one manifest is linked."
      },
      {
        title: "How to use it",
        bodyMd:
          "1. When creating a mission that carries cargo/equipment, tick **Assets / equipment being moved**.\n2. Create the packing list in AM (`am.1pwrafrica.com/loadout`).\n3. Open the mission on the approval view and paste the manifest document id into the **AM loadout manifest** box → **Link**.\n4. Once linked, the checkout gate turns green and the trip can be checked out.\n\nMultiple manifests can be linked to one mission. The manifest content stays in AM; Fleet Hub only enforces the link exists."
      }
    ]
  },
  {
    slug: "mechanical-checklist-50km-gate",
    title: "Vehicles headed >50km now need a fleet mechanical checklist before allocation",
    summary:
      "When fleet allocates a vehicle to a destination beyond 50km from the vehicle's current location, a passing detailed mechanical inspection (≤14 days) is required — or a fleet-lead override with a written reason.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-07-03",
    appVersion: "0.4.8",
    pages: [
      {
        title: "Why this changed",
        bodyMd:
          "Local trips (in and around HQ) don't need the same mechanical scrutiny as a field deployment to a distant site. Before, the mechanical-inspection gate was either always skipped or tied to a manual *Field* dropdown the requester chose themselves — neither reflected where the vehicle was actually driving.\n\nNow the gate is **distance-aware**: it triggers when the destination is more than **50 km** from the vehicle's *current location* (great-circle distance, with an HQ fallback when the vehicle's location GPS isn't set)."
      },
      {
        title: "What fleet leads see",
        bodyMd:
          "- On the **Fleet: reserve vehicles** card, each candidate shows **`mechanical inspection required`** or **`inspection on file`** in the dropdown when the destination is >50km away.\n- Selecting a vehicle that needs an inspection shows the distance and the requirement inline.\n- To reserve without an inspection, the fleet lead enters an **override reason (8+ chars)** — the same field already used for overlap / registration-disc overrides.\n- The gate also re-runs at trip checkout (so an inspection that aged out between reservation and checkout is caught), and a recent fleet-lead override carries forward so you don't have to override twice."
      }
    ]
  },
  {
    slug: "mission-pipeline-view",
    title: "See exactly where a mission is in its lifecycle",
    summary:
      "Every mission now shows a stepper (Draft → Submitted → Approved → Vehicle reserved → Checked out → Departed → Checked in) so you always know what's next and who acted.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-07-03",
    appVersion: "0.4.8",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "The mission → trip flow used to be scattered across **Missions**, **Trips**, and **Vehicle checks** with no single view of where a mission stood. Now each mission card shows a **pipeline stepper** with all seven lifecycle stages, and the expanded detail includes a full **Lifecycle timeline** (created, approved, vehicle reserved, checked out, departed, checked in) with timestamps and actors.\n\nEach reached step is a deep link — click **Vehicle reserved** to jump to the trip checkout for that mission, **Departed** to open the active trip."
      },
      {
        title: "Better cross-page navigation",
        bodyMd:
          "When you follow a deep link from one workflow into another (e.g. *Create mission now* from the Trips page, or *Complete driver checklist* from the readiness panel), the destination now shows a **← Back to** link so you can return to where you came from instead of getting lost in the sidebar."
      }
    ]
  },
  {
    slug: "mission-route-origin",
    title: "Missions now capture where the trip starts, not just where it's going",
    summary:
      "Every mission now records a route origin (departure point) so reviewers see the full From → To route on the approval view, not just the destination.",
    category: "reconfigure",
    audience: "all",
    effectiveAt: "2026-07-03",
    appVersion: "0.4.8",
    pages: [
      {
        title: "What changed",
        bodyMd:
          "Before, a mission profile only stored the **destination** — so on the *Missions pending management approval* view, a one-way field deployment to SEH showed `To SEH` with no indication of where the vehicle was actually departing from. That made route planning, fuel estimation, and driver assignment ambiguous for reviewers.\n\nNow every mission captures a **Route origin / departure point** (defaults to `HQ`), stored on the mission itself.",
      },
      {
        title: "What you'll see",
        bodyMd:
          "- **Mission creation form** has a new *Route origin / departure point* dropdown (defaults to HQ) shown for every trip shape.\n- **Mission approval view** header now reads `From HQ · To SEH · <date>`, and the detail panel has a dedicated **Origin** field plus a **Planned route** line that shows the full `HQ -> SEH` (or `HQ -> stop1 -> stop2` for multi-stop).\n- Existing missions created before this change default their origin to `HQ` so nothing breaks.\n- The origin carries through to trip checkout and the HR deployments API as the canonical departure point.",
      },
    ],
  },
  {
    slug: "trip-departure-tracker-crosscheck",
    title: "Start trip records the real departure time",
    summary:
      "A separate Start trip action now stamps the actual physical departure (not the checkout time) and flags tracker discrepancies when a vehicle leaves later than planned.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-06-29",
    appVersion: "0.4.8",
    pages: [
      {
        title: "Why this changed",
        bodyMd:
          "Before, the trip's **checkout time** was treated as the departure. In practice the team often inspects the evening before and leaves the next morning — so the recorded 'departure' was wrong, which made HR timecards and route reconciliation ambiguous.\n\nNow there are **two separate events**:\n- **Check out** — keys/ODO handed over (unchanged).\n- **Start trip / Depart now** — the vehicle physically leaves. This is the timestamp HR treats as the canonical field-deployment start.",
      },
      {
        title: "What you'll see",
        bodyMd:
          "- On the **Trips** page, active trips show *Checked out*, *Departed*, and *Planned* separately.\n- A **Start trip** button opens a small form to confirm departure (and optionally correct the ODO).\n- If your pre-departure checklist is older than 24 hours, the readiness gate blocks departure until you re-inspect or an approver overrides with a reason.\n- For vehicles with working trackers, the system cross-checks the planned departure date against the tracker's first movement and **flags a discrepancy** if the vehicle only moved the next day.",
      },
    ],
  },
  {
    slug: "passenger-manifest-from-hr",
    title: "Passenger manifest on the driver vehicle check",
    summary:
      "Passengers are now picked from the live HR directory (by employee ID) instead of free text — no more misspellings, and HR can link timecards to a specific deployment.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-06-29",
    appVersion: "0.4.8",
    pages: [
      {
        title: "What changed on the checklist",
        bodyMd:
          "When you fill a **departing** driver vehicle check, there's a new **Passenger manifest** section. Filter by country and department, then search by name/email/ID and add each person traveling on the vehicle.\n\nEach passenger is referenced by their **HR employee ID** — never typed free text — so:\n- names can't be misspelled or ambiguous,\n- HR can later link an employee's timecard to the exact field-deployment inspection.\n\nThe driver is still captured separately at the top of the form; the manifest is for the **additional personnel** riding the vehicle.",
      },
      {
        title: "Where the data comes from",
        bodyMd:
          "The picker queries the HR Portal (`hr.1pwrafrica.com`) employee directory server-side, filtered by country and department. The country/department filter options are pulled live from HR too, so they stay in sync as HR adds departments or countries.\n\nIf HR is temporarily unreachable, the picker shows a clear error — re-open it once HR is back.",
      },
    ],
  },
  {
    slug: "hr-deployments-api",
    title: "HR can now read field deployments from Fleet Hub",
    summary:
      "New read-only API lets the HR Portal gate timecards on the canonical field-deployment start date and link to the driver inspection checklist.",
    category: "feature",
    audience: "admin",
    effectiveAt: "2026-06-29",
    appVersion: "0.4.8",
    pages: [
      {
        title: "What HR can call",
        bodyMd:
          "Three read-only endpoints on `fm.1pwrafrica.com`, authenticated with an `X-API-Key` issued by Fleet:\n\n- `GET /api/deployments/current?employee_id=…` — the employee's **active** field deployment (or 404).\n- `GET /api/deployments?employee_id=…&from=&to=` — date-ranged history.\n- `GET /api/deployments/inspection/{id}` — a single, redacted inspection record (the deep link an HR approver opens from a timecard).\n\n`deployment_start_date` is the canonical start HR uses — it's the trip's actual departure time. Full contract: `API/DEPLOYMENTS_HR_API.md`.",
      },
    ],
  },
  {
    slug: "mission-trip-drafts",
    title: "Save missions and trips as drafts before submitting",
    summary:
      "Missions and trips can be saved and edited later before submission, visible only to the creator + admin + IT. Stale drafts are wiped after 30 days.",
    category: "feature",
    audience: "all",
    effectiveAt: "2026-05-30",
    appVersion: "0.4.8",
    archived: true,
    pages: [
      {
        title: "Drafts workflow",
        bodyMd:
          "- **Missions**: save as draft, edit later, then submit for approval.\n- **Trips**: save a private trip draft before checking out.\n- **Trip checkout** now shows a **Create mission now** shortcut when no eligible missions exist.\n- Drafts are private to the **creator + admin + IT** (fleet leads/managers don't see others' drafts by role alone).\n- Unsubmitted drafts older than **30 days** are purged automatically (daily cron).",
      },
    ],
  },
  {
    slug: "pr-centered-site-sync",
    title: "Realtime site sync with PR as the hub",
    summary:
      "Sites created/updated in UGP or PR now flow to AM and Fleet Hub in near-realtime. PR is the canonical source for sites including GPS.",
    category: "reconfigure",
    audience: "admin",
    effectiveAt: "2026-05-30",
    appVersion: "0.4.8",
    archived: true,
    pages: [
      {
        title: "How site data flows now",
        bodyMd:
          "- **UGP → PR**: UGP pushes site events to PR, which normalizes them (including GPS) into `referenceData_sites`.\n- **PR → AM / FM**: PR fans out canonical site payloads to both systems; FM ingests at `POST /api/sync/site-ingest` with GPS-preserving metadata merges.\n- **PR site form** now requires latitude/longitude (map picker).\n\nResult: route estimation in FM no longer fails for sites that UGP knows about but FM didn't have GPS for. See `API/SITE_SYNC_INGEST.md`.",
      },
    ],
  },
  {
    slug: "ugp-site-pull",
    title: "Fleet Hub pulls sites and GPS from UGP",
    summary:
      "Admins can pull country-aware site codes (with GPS) from UGP into Fleet Hub on demand, with a legacy-coordinate fallback for route estimation.",
    category: "feature",
    audience: "admin",
    effectiveAt: "2026-05-30",
    appVersion: "0.4.8",
    archived: true,
    pages: [
      {
        title: "Pulling sites from UGP",
        bodyMd:
          "`POST /api/sync/ugp-sites` (admin/fleet-mgmt only) fetches each configured country's site config from UGP and upserts into FM's `reference_data`, merging GPS into existing metadata without dropping other keys. Sites UGP doesn't carry GPS for fall back to known legacy coordinates so route estimation still works.\n\nSee `API/UGP_SITE_SYNC.md`.",
      },
    ],
  },
];
