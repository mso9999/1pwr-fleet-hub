/**
 * Grouped sidebar: every page the flat menu had is still linked exactly once, the
 * active item is the longest match, and every label exists in EN and FR.
 * Run: npm run test:app-shell-nav
 */
import assert from "node:assert/strict";
import { NAV_GROUPS, NAV_ITEMS, activeNavHref } from "../src/lib/app-nav";
import { messages } from "../src/i18n/messages";

const PREVIOUS_FLAT_MENU = [
  "/", "/map", "/vehicles", "/trips", "/fleet-reservations", "/vehicle-checks",
  "/ehs-approved-drivers", "/fm-quiz", "/work-orders", "/maintenance", "/mechanics",
  "/triage", "/vehicle-requests", "/fuel-calculator", "/vehicle-country-changes",
  "/personal-vehicle-reimbursement", "/daily-update", "/tco", "/reports", "/inspections",
  "/guide", "/report-issue", "/admin",
];

const hrefs = NAV_ITEMS.map((i) => i.href);
assert.deepEqual([...hrefs].sort(), [...PREVIOUS_FLAT_MENU].sort(), "same pages, each once");
assert.deepEqual(
  NAV_GROUPS.map((g) => g.id),
  ["home", "dispatch", "readiness", "maintenance", "costs", "help", "administration"]
);

const cases: Array<[string, string | null]> = [
  ["/", "/"],
  ["/vehicles", "/vehicles"],
  ["/vehicles/abc", "/vehicles"],
  ["/vehicle-checks", "/vehicle-checks"],
  ["/vehicle-requests", "/vehicle-requests"],
  ["/vehicle-country-changes", "/vehicle-country-changes"],
  ["/guide/inspections", "/guide"],
  ["/admin/fleet-mechanics", "/admin"],
  ["/whats-new", null],
  ["/login", null],
];
for (const [path, want] of cases) assert.equal(activeNavHref(path), want, path);

function lookup(tree: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree);
}
const keys = [
  ...NAV_ITEMS.map((i) => i.labelKey),
  ...NAV_GROUPS.flatMap((g) => (g.labelKey ? [g.labelKey] : [])),
  "shell.collapse", "shell.expandSidebar", "shell.collapseSidebar", "shell.openMenu",
  "shell.mainNavigation", "shell.backToNexus",
];
for (const locale of ["en", "fr"] as const) {
  for (const key of keys) {
    assert.equal(typeof lookup(messages[locale], key), "string", `${locale} ${key}`);
  }
}

console.log(`app-shell-nav: ${NAV_ITEMS.length} links in ${NAV_GROUPS.length} groups, ${cases.length} path cases, ${keys.length * 2} labels OK`);
