/**
 * Fleet sidebar model (pure, no React) so it can be tested with tsx.
 */
export type NavItem = { href: string; labelKey: string; icon: string };
export type NavGroup = { id: string; labelKey: string | null; items: readonly NavItem[] };

/**
 * Grouped sidebar (Nexus overhaul blueprint: Dispatch, Readiness, Maintenance, Costs & reporting,
 * Administration). Page URLs are unchanged. Groups never hide their items, so every
 * `data-tutorial="nav-…"` target stays in the DOM for the guided tutorial.
 */
export const NAV_GROUPS: readonly NavGroup[] = [
  { id: "home", labelKey: null, items: [{ href: "/", labelKey: "nav.dashboard", icon: "grid" }] },
  {
    id: "dispatch",
    labelKey: "navGroups.dispatch",
    items: [
      { href: "/vehicle-requests", labelKey: "nav.requests", icon: "inbox" },
      { href: "/trips", labelKey: "nav.trips", icon: "route" },
      { href: "/fleet-reservations", labelKey: "nav.fleetReservations", icon: "calendar" },
      { href: "/map", labelKey: "nav.fleetMap", icon: "map" },
    ],
  },
  {
    id: "readiness",
    labelKey: "navGroups.readiness",
    items: [
      { href: "/vehicles", labelKey: "nav.vehicles", icon: "truck" },
      { href: "/vehicle-checks", labelKey: "nav.vehicleChecks", icon: "shield" },
      { href: "/ehs-approved-drivers", labelKey: "nav.ehsApprovedDrivers", icon: "idCard" },
      { href: "/fm-quiz", labelKey: "nav.fmAppQuiz", icon: "clipboard" },
    ],
  },
  {
    id: "maintenance",
    labelKey: "navGroups.maintenance",
    items: [
      { href: "/triage", labelKey: "nav.triage", icon: "scale" },
      { href: "/work-orders", labelKey: "nav.workOrders", icon: "wrench" },
      { href: "/maintenance", labelKey: "nav.maintenance", icon: "calendar" },
      { href: "/inspections", labelKey: "nav.inspections", icon: "clipboard" },
      { href: "/mechanics", labelKey: "nav.mechanics", icon: "users" },
    ],
  },
  {
    id: "costs",
    labelKey: "navGroups.costs",
    items: [
      { href: "/fuel-calculator", labelKey: "nav.fuelCalculator", icon: "wallet" },
      { href: "/personal-vehicle-reimbursement", labelKey: "nav.personalVehicleReimbursement", icon: "wallet" },
      { href: "/tco", labelKey: "nav.tcoAnalytics", icon: "trending" },
      { href: "/reports", labelKey: "nav.reports", icon: "chart" },
      { href: "/daily-update", labelKey: "nav.dailyUpdate", icon: "document" },
    ],
  },
  {
    id: "help",
    labelKey: "navGroups.help",
    items: [
      { href: "/guide", labelKey: "nav.userGuide", icon: "book" },
      { href: "/report-issue", labelKey: "nav.reportIssue", icon: "alert" },
    ],
  },
  {
    id: "administration",
    labelKey: "navGroups.administration",
    items: [
      { href: "/vehicle-country-changes", labelKey: "nav.countryTransfers", icon: "globe" },
      { href: "/admin", labelKey: "nav.admin", icon: "settings" },
    ],
  },
];

export const NAV_ITEMS: readonly NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

export const NEXUS_HOME = "https://nexus.1pwrafrica.com/";
export const SIDEBAR_KEY = "fleet.sidebar.collapsed";

/** Longest matching href wins, so `/vehicle-checks` is not claimed by `/vehicles`. */
export function activeNavHref(pathname: string): string | null {
  let best: string | null = null;
  for (const item of NAV_ITEMS) {
    const hit =
      item.href === pathname ||
      (item.href !== "/" && (pathname === item.href || pathname.startsWith(item.href + "/")));
    if (hit && (!best || item.href.length > best.length)) best = item.href;
  }
  return best;
}

