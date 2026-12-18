export const OFFICE_TOOLKIT_ITEMS = [
  ["starScrewdriver", "Star (Phillips) screwdriver"],
  ["flatScrewdriver", "Flat-head screwdriver"],
  ["openEndedWrenches", "Open-ended wrenches: 8, 10, 12, 13, 14, 17 and 19 mm"],
  ["adjustableWrench", "Adjustable wrench"],
] as const;

export type OfficeToolkitItem = (typeof OFFICE_TOOLKIT_ITEMS)[number][0];
export type OfficeCoverage = "within" | "outside" | "unknown";
export type OfficeToolkitStatus = "within_office_radius" | "outside_kit_confirmed" | "unknown_kit_confirmed";

export function validateOfficeToolkit(
  direction: string,
  coverage: unknown,
  checks: unknown,
): { ok: true; status: OfficeToolkitStatus | null } | { ok: false; error: string } {
  if (direction !== "departing") return { ok: true, status: null };
  if (coverage === "within") return { ok: true, status: "within_office_radius" };
  if (coverage !== "outside" && coverage !== "unknown") {
    return { ok: false, error: "Confirm whether the whole planned route stays within 50 km of a OnePower office." };
  }
  const answers = checks && typeof checks === "object" ? checks as Record<string, unknown> : {};
  const missing = OFFICE_TOOLKIT_ITEMS.filter(([key]) => answers[key] !== true).map(([, label]) => label);
  if (missing.length > 0) {
    return { ok: false, error: `Confirm these tools are in the vehicle before departure: ${missing.join("; ")}.` };
  }
  return { ok: true, status: coverage === "outside" ? "outside_kit_confirmed" : "unknown_kit_confirmed" };
}

export function officeToolkitStatusLabel(status: unknown): string | null {
  switch (status) {
    case "within_office_radius": return "Within 50 km of an office throughout · toolkit not required";
    case "outside_kit_confirmed": return "Outside the 50 km office radius · toolkit confirmed";
    case "unknown_kit_confirmed": return "Office coverage uncertain · toolkit confirmed";
    default: return null;
  }
}
