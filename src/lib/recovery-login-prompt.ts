import type { RecoveryGapAction } from "./recovery-gap-links";

type Candidate = {
  id: string;
  code: string;
  estimate: number | null;
  gapActions: Record<string, RecoveryGapAction[]>;
};

export function ownsFleetTriage(role: string, fleetDepartment: boolean, scopedLead: boolean): boolean {
  const r = role.toLowerCase();
  return r !== "superadmin" && (scopedLead || (fleetDepartment && (r === "manager" || r === "admin")));
}

export function buildRecoveryLoginPrompt(
  rows: Candidate[],
  review: { current: boolean; adjustments: { vehicleId: string }[] } | null,
) {
  if (!rows.length) return null;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const recommendations = review?.current ? review.adjustments.flatMap(({ vehicleId }) => byId.get(vehicleId) ?? []) : [];
  const ordered = [...new Map([...recommendations, ...rows].map((row) => [row.id, row])).values()];
  const actions = ordered.flatMap((row) =>
    Object.values(row.gapActions).flatMap((choices) => {
      // Prefer the first action from each actual gap, preserving the existing-PR safeguard.
      const action = choices[0];
      return action ? [{ code: row.code, vehicleId: row.id, action }] : [];
    }));
  const unique = [...new Map(actions.map((item) => [`${item.vehicleId}:${JSON.stringify(item.action)}`, item])).values()];
  const next = ordered.flatMap((row) => unique.find((a) => a.vehicleId === row.id) ?? []).slice(0, 3);
  return {
    down: rows.length,
    incomplete: rows.filter((row) => row.estimate === null).length,
    review: recommendations.length ? "recommended" as const : !review ? "none" as const :
      review.current ? "current" as const : "stale" as const,
    first: recommendations[0]?.code ?? rows.find((row) => row.estimate !== null)?.code ?? null,
    next,
  };
}

export type RecoveryLoginPrompt = NonNullable<ReturnType<typeof buildRecoveryLoginPrompt>>;
