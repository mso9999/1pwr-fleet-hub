import { bPermitStatus, type PermitState } from "@/lib/vehicle-permit";
import { registrationDiscMissionBlocked, registrationDiscDashboardTier, normalizeCalendarDay } from "@/lib/registration-disc";

export interface VehicleDocumentsVehicle {
  code: string;
  owner_country?: string | null;
  registration_disc_expiry_date?: string | null;
  b_permit_number?: string | null;
  b_permit_expiry_date?: string | null;
}

type Tone = "red" | "amber" | "green" | "zinc";
const TONE: Record<Tone, string> = {
  red: "border-red-300 bg-red-50 text-red-900",
  amber: "border-amber-300 bg-amber-50 text-amber-900",
  green: "border-emerald-200 bg-emerald-50 text-emerald-900",
  zinc: "border-zinc-200 bg-white text-zinc-700",
};
const PERMIT_TONE: Record<PermitState, Tone> = {
  expired: "red", lapses_during_trip: "amber", expires_within_30: "amber", not_on_file: "amber", valid: "green",
};
const BADGE: Record<Tone, string> = { red: "EXPIRED", amber: "CHECK", green: "VALID", zinc: "—" };

function Row({ label, tone, badge, children }: { label: string; tone: Tone; badge?: string; children: React.ReactNode }) {
  return (
    <div className={`flex items-start justify-between gap-3 rounded-lg border px-3 py-2 ${TONE[tone]}`} data-doc-tone={tone}>
      <div className="min-w-0">
        <div className="text-sm font-semibold">{label}</div>
        <div className="text-xs">{children}</div>
      </div>
      <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wide ring-1 ring-current">{badge ?? BADGE[tone]}</span>
    </div>
  );
}

/**
 * Vehicle documents on the departing driver checklist: the driver confirms the
 * paper permit matches before leaving. Expired B permit = do not depart (the
 * depart route refuses it without override).
 */
export function VehicleDocumentsPanel({
  vehicle,
  todayYmd,
  tripEndYmd,
}: {
  vehicle: VehicleDocumentsVehicle | null | undefined;
  todayYmd: string;
  tripEndYmd?: string | null;
}) {
  if (!vehicle) return null;
  const showPermit =
    String(vehicle.owner_country || "").toUpperCase() === "LS" || !!String(vehicle.b_permit_expiry_date || "").trim();
  const permit = bPermitStatus(todayYmd, vehicle.b_permit_expiry_date, tripEndYmd);
  const permitTone = PERMIT_TONE[permit.state];
  const number = String(vehicle.b_permit_number || "").trim();

  const disc = normalizeCalendarDay(vehicle.registration_disc_expiry_date);
  const discTier = disc ? registrationDiscDashboardTier(todayYmd, disc) : null;
  const discLapses = disc && tripEndYmd ? registrationDiscMissionBlocked(tripEndYmd, disc) : false;
  const discTone: Tone = !disc ? "zinc" : discTier === "expired" ? "red" : discLapses || discTier === "within_30" ? "amber" : "green";

  return (
    <div className="space-y-2" data-testid="vehicle-documents">
      <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Vehicle documents — {vehicle.code}</div>
      {showPermit && permit.state === "expired" && (
        <div className="rounded-lg border-2 border-red-500 bg-red-100 px-3 py-2 text-sm font-bold text-red-900" role="alert">
          Do not depart: the B permit expired on {permit.expiry}. Renew it before this vehicle travels.
        </div>
      )}
      {showPermit && (
        <Row label={`B permit${number ? ` No. ${number}` : ""}`} tone={permitTone} badge={permit.state === "not_on_file" ? "NOT ON FILE" : undefined}>
          {permit.state === "not_on_file"
            ? "Not recorded in Fleet. Check the paper permit in the vehicle is valid, then record it on the vehicle page."
            : `${permit.message} Confirm the paper permit in the vehicle shows this date.`}
        </Row>
      )}
      <Row label="Registration disc" tone={discTone}>
        {!disc
          ? "No disc expiry on file."
          : discTier === "expired"
            ? `Expired on ${disc}.`
            : discLapses
              ? `Expires on ${disc}, before this trip returns on ${normalizeCalendarDay(tripEndYmd)}.`
              : `Valid until ${disc}.`}
      </Row>
    </div>
  );
}
