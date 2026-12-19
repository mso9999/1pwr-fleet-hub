/**
 * Lesotho road-transport B permit (Road Transport Regulations 1981, reg. 6): a goods
 * vehicle must carry a valid permit. Tracked per vehicle as `b_permit_number` and
 * `b_permit_expiry_date` (YYYY-MM-DD, the "Valid Until" date on the paper permit).
 *
 * Client-safe: no DB imports. Used by trip readiness, the dashboard, the vehicle page
 * and the departing driver checklist so they all agree.
 */
import { calendarDaysUntil, normalizeCalendarDay } from "@/lib/registration-disc";

export type PermitState =
  | "not_on_file"
  | "expired"
  | "lapses_during_trip"
  | "expires_within_30"
  | "valid";

export interface PermitStatus {
  state: PermitState;
  expiry: string;
  /** Days from today to expiry (negative once expired); null when not on file. */
  daysLeft: number | null;
  /** Plain-language line for drivers and dispatch. */
  message: string;
}

/**
 * @param todayYmd     calendar day being checked (departure day at checkout)
 * @param expiryRaw    vehicles.b_permit_expiry_date
 * @param tripEndYmd   last day of the trip/mission window, if known
 */
export function bPermitStatus(todayYmd: string, expiryRaw: unknown, tripEndYmd?: string | null): PermitStatus {
  const expiry = normalizeCalendarDay(expiryRaw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
    return { state: "not_on_file", expiry: "", daysLeft: null, message: "No B permit on file for this vehicle." };
  }
  const daysLeft = calendarDaysUntil(todayYmd, expiry);
  // The permit is valid through its "Valid Until" day.
  if (daysLeft !== null && daysLeft < 0) {
    return {
      state: "expired", expiry, daysLeft,
      message: `B permit expired on ${expiry}. The vehicle must not travel until the permit is renewed.`,
    };
  }
  const end = normalizeCalendarDay(tripEndYmd);
  if (end && end > expiry) {
    return {
      state: "lapses_during_trip", expiry, daysLeft,
      message: `B permit expires on ${expiry}, before this trip returns on ${end}.`,
    };
  }
  if (daysLeft !== null && daysLeft <= 30) {
    return {
      state: "expires_within_30", expiry, daysLeft,
      message: daysLeft === 0 ? `B permit expires today (${expiry}).` : `B permit expires in ${daysLeft} day(s), on ${expiry}.`,
    };
  }
  return { state: "valid", expiry, daysLeft, message: `B permit valid until ${expiry}.` };
}

/** Normalise user input for the permit expiry column: YYYY-MM-DD or null. Throws on junk. */
export function parsePermitExpiryInput(value: unknown): string | null {
  const s = String(value ?? "").trim();
  if (!s) return null;
  const day = s.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error("B permit expiry must be a date (YYYY-MM-DD).");
  }
  const [y, m, d] = day.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new Error("B permit expiry must be a valid calendar date (YYYY-MM-DD).");
  }
  return day;
}

/** Normalise the permit number (as printed, e.g. 0001234). */
export function parsePermitNumberInput(value: unknown): string {
  const s = String(value ?? "").trim();
  if (s.length > 40) throw new Error("B permit number is too long.");
  return s;
}
