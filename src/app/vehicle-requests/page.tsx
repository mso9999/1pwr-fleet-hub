"use client";

import { useMissionSubmissionReview } from "@/components/MissionSubmissionReview";
import type { MissionReviewChoice } from "@/lib/mission-submission-review";
import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { RefTag } from "@/components/RefTag";
import { NextActionControl } from "@/components/NextActionControl";
import { useT } from "@/i18n/locale-context";
import { cancelTripAction, nextActionFor, nextActionForRequest, type NextAction } from "@/lib/request-next-action";
import { logisticsStatusKey, missionStatusKey } from "@/lib/request-row-label";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import {
  EntityPickerField,
  type EntityPickerOption,
} from "@/components/ui/entity-picker";
import { useAuth } from "@/lib/auth-context";
import { jsonHeadersWithBearer } from "@/lib/client-bearer";
import { useTutorial } from "@/components/tutorial/tutorial-context";
import { ASSET_CLASS, ASSET_CLASS_LABELS, type AssetClass } from "@/types";
import { lPer100kmToUsMpg } from "@/lib/vehicle-fuel-lookup";
import { useOverrideCapability } from "@/lib/useOverrideCapability";
import { cn } from "@/lib/utils";
import {
  MissionPipelineStepper,
  MissionLifecycleTimeline,
} from "@/components/MissionPipeline";
import { MissionNextOwnerBanner } from "@/components/MissionNextOwnerBanner";
import { MissionFuelFundingCard, type MissionPrLink } from "@/components/MissionFuelFundingCard";
import { NO_TRIP_EXPIRE_AFTER_DAYS } from "@/lib/stale-no-trip";
import type { CapacityShortfall } from "@/lib/capacity-shortfall";
import {
  EhsCompliantDriverPickerField,
  type DesignatedOperatorSelection,
} from "@/components/EhsCompliantDriverPickerField";
import {
  PassengerManifestPicker,
  parsePersonnelManifest,
  manifestDisplayNames,
  type ManifestPassenger,
} from "@/components/PassengerManifestPicker";
import { FuelBudgetPanel, type FuelStopDraft } from "@/components/FuelBudgetPanel";
import { MissionRouteEditor, type MissionRouteValue } from "@/components/MissionRouteEditor";
import { MissionRouteMap } from "@/components/MissionRouteMap";
import { PendingMissionApprovalActions } from "@/components/PendingMissionApprovalActions";
import { PendingMissionDetailsBoundary } from "@/components/PendingMissionDetailsBoundary";
import type { FuelDisposition } from "@/lib/fuel-calculator";
import { reserveVehicleBody } from "@/lib/reserve-vehicle-body";
import { buildStoredMissionStops, normalizeRouteStops, validateRoutePlan } from "@/lib/trip-route";
import { arrangeMissionRoute, formatMissionRouteSummary } from "@/lib/mission-route-summary";
import {
  countSimilarPendingMissions,
  formatMissionSubmittedAt,
  possibleDuplicateHint,
  sortMissionsNewestFirst,
} from "@/lib/mission-submitted-time";
import { RequestTile, RequestsGroupModal, type RequestTileTone } from "@/components/RequestTiles";
import { CancelTripButton } from "@/components/CancelTripButton";
import { unclosedLabelText, type UnclosedAnnotation } from "@/lib/unclosed-archive";
import {
  buildMissionTileGroups,
  deepLinkMissionIdFromParams,
  missionCardDomId,
  tileForMission,
  tilePendingCount,
  type RequestTileKey,
} from "@/lib/request-tiles";

/** Mirrors `OpenMissionRequest` from `@/lib/vehicle-request-duplicates` (server-only module). */
interface OpenMissionRequestRow {
  id: string;
  purpose: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  requestedById: string;
  requestedByName: string;
  assignedVehicleCode: string | null;
  allocated: boolean;
}

function formatOpenRequestTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso.slice(0, 16);
  return new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

interface RequestRow {
  id: string;
  requested_by_id: string;
  requested_by_name: string;
  requested_for: string;
  purpose: string;
  destination: string;
  departure_date: string;
  return_date: string;
  passengers: string;
  required_vehicle_class: string;
  loadout_description: string;
  priority: string;
  status: string;
  approved_by_name: string;
  rejection_reason: string;
  assigned_vehicle_id: string | null;
  /** COALESCE(vr.assigned_vehicle_id, mission.assigned_vehicle_id) from list API */
  display_assigned_vehicle_id?: string | null;
  assigned_vehicle_code: string | null;
  assigned_vehicle_make: string | null;
  assigned_vehicle_model: string | null;
  notes: string;
  created_at: string;
  estimated_route_km?: number | null;
  estimated_fuel_liters?: number | null;
  fuel_efficiency_l_per_100km?: number | null;
  /** EHS register — joined for logistics requests */
  designated_operator_label?: string | null;
  designated_operator_email?: string | null;
  /** Rest & recuperation / travel policy — na | pending | approved */
  rr_status?: string;
  /** Joined from users.email for requestor permission checks */
  requested_by_email?: string | null;
  mission_id?: string | null;
  mission_title?: string | null;
  mission_destination?: string | null;
  mission_departure_date?: string | null;
  mission_return_date?: string | null;
  mission_trip_shape?: string | null;
  mission_status?: string | null;
  mission_trip_id?: string | null;
  mission_approval_status?: string | null;
}

interface MissionStopRow {
  id?: string;
  stop_order: number;
  location: string;
  load_out?: string;
  load_in?: string;
  notes?: string;
  lat?: number | null;
  lng?: number | null;
}

interface PoolVehicle {
  id: string;
  code: string;
  make: string;
  model: string;
  pool: string;
  current_location: string;
  /** Present when API returns full vehicle row (operational vs deployed). */
  status?: string;
}

interface PoolData {
  pools: Record<string, PoolVehicle[]>;
  availableCount: number;
  statusCounts: Record<string, number>;
  pendingRequests: RequestRow[];
}

const STATUS_COLORS: Record<string, string> = {
  requested: "warning",
  approved: "success",
  assigned: "success",
  rejected: "destructive",
  completed: "secondary",
  cancelled: "secondary",
};

const MISSION_PROFILE_OPTIONS: { value: string; label: string }[] = [
  { value: "local", label: "Local / HQ vicinity" },
  { value: "field", label: "Field deployment" },
];

/** Filters / column labels for list view */
const STATUS_FILTERS: { status: string; label: string }[] = [
  { status: "requested", label: "Pending approval" },
  { status: "approved", label: "Approved requests" },
  { status: "assigned", label: "Assigned" },
  { status: "completed", label: "Completed" },
  { status: "rejected", label: "Rejected" },
  { status: "cancelled", label: "Cancelled" },
];

const KNOWN_STATUS = new Set(STATUS_FILTERS.map((p) => p.status));

function countByStatus(requests: RequestRow[], status: string): number {
  return requests.filter((r) => r.status === status).length;
}

function normalizeTripShape(s: string | undefined): "one_way" | "round_trip" | "multi_stop" {
  const v = String(s || "").toLowerCase();
  if (v === "round_trip") return "round_trip";
  if (v === "multi_stop") return "multi_stop";
  return "one_way";
}

function tripShapeLabel(s: string | undefined): string {
  const v = normalizeTripShape(s);
  if (v === "round_trip") return "Round trip";
  if (v === "multi_stop") return "Multi-stop";
  return "One-way";
}

function missionOriginLabel(m: PlannedMissionRow): string {
  const origin = String(m.departure_location || "").trim();
  return origin || "HQ";
}

const FUEL_DISPOSITION_LABELS: Record<string, string> = {
  pr_requested: "fuel PR requested",
  in_deployment_budget: "in deployment budget",
};

function missionFuelSummary(m: PlannedMissionRow): string {
  if ((m.transport_mode || "company_vehicle") !== "company_vehicle") return "No company vehicle";
  const km = m.fuel_total_km;
  if (km == null || !(km > 0)) return "Not calculated";
  const cur = m.fuel_currency || "";
  const parts = [`${km} km${m.fuel_estimated_km && m.fuel_estimated_km > 0 ? " (partly estimated)" : ""}`];
  if (m.fuel_liters != null && m.fuel_liters > 0) {
    parts.push(
      `${m.fuel_liters} L${m.fuel_economy_l_per_100km ? ` at ${m.fuel_economy_l_per_100km} L/100 km` : ""}`
    );
  }
  if (m.fuel_budget != null && m.fuel_budget > 0) {
    parts.push(
      `budget ${m.fuel_budget.toLocaleString()} ${cur} (cost ${m.fuel_cost?.toLocaleString() ?? "—"} × ${m.fuel_safety_factor ?? "—"} at ${m.fuel_pump_price ?? "—"} ${cur}/L)`
    );
  } else if (m.fuel_liters != null && m.fuel_liters > 0) {
    parts.push("no pump price set");
  }
  const disp = FUEL_DISPOSITION_LABELS[String(m.fuel_disposition || "")];
  if (disp) parts.push(disp);
  return parts.join(" · ");
}

/** Date (YYYY-MM-DD) an approved mission with no trip is cleared by the daily job. */
function noTripClearDate(m: PlannedMissionRow): string | null {
  const t = m.approved_at ? Date.parse(m.approved_at) : NaN;
  if (!Number.isFinite(t)) return null;
  return new Date(t + NO_TRIP_EXPIRE_AFTER_DAYS * 86_400_000).toISOString().slice(0, 10);
}

function missionRoutePoints(m: PlannedMissionRow): Array<{ label: string; siteCode?: string; lat?: number | null; lng?: number | null }> {
  const arranged = arrangeMissionRoute({
    departureLocation: m.departure_location,
    destination: m.destination,
    stops: Array.isArray(m.stops) ? m.stops : [],
  });
  const points: Array<{ label: string; siteCode?: string; lat?: number | null; lng?: number | null }> = [
    { label: arranged.origin, siteCode: arranged.origin },
  ];
  for (const p of arranged.path) {
    points.push(
      p.stop
        ? { label: p.label, siteCode: p.label, lat: p.stop.lat ?? null, lng: p.stop.lng ?? null }
        : { label: p.label, siteCode: p.label }
    );
  }
  // A round trip's way back is drawn by the map itself; any other shape keeps its closing stop.
  if (arranged.returnLeg && normalizeTripShape(m.trip_shape) !== "round_trip") {
    const r = arranged.returnLeg;
    points.push({ label: arranged.origin, siteCode: arranged.origin, lat: r.lat ?? null, lng: r.lng ?? null });
  }
  return points;
}

function missionRouteSummary(m: PlannedMissionRow): string {
  return formatMissionRouteSummary({
    departureLocation: m.departure_location,
    destination: m.destination,
    stops: m.stops,
    separator: " -> ",
  });
}

interface RefRow {
  code: string;
  label: string;
  active: number;
  meta?: string;
}

interface PlannedMissionRow extends Partial<UnclosedAnnotation> {
  id: string;
  destination: string;
  departure_location?: string;
  departure_date: string;
  return_date: string;
  passengers: string;
  crew_size?: number;
  personnel_manifest?: string;
  loadout_summary: string;
  title: string;
  status: string;
  approval_status?: string;
  mission_profile?: string;
  trip_shape?: string;
  stops?: MissionStopRow[];
  stop_count?: number;
  required_vehicle_class?: string;
  assigned_vehicle_id?: string | null;
  assigned_vehicle_code?: string | null;
  assigned_vehicle_status?: string;
  assigned_at?: string | null;
  assigned_by_name?: string | null;
  lifecycle_status?: string;
  rr_status?: string;
  fuel_total_km?: number | null;
  fuel_estimated_km?: number | null;
  fuel_liters?: number | null;
  fuel_cost?: number | null;
  fuel_budget?: number | null;
  fuel_currency?: string | null;
  fuel_economy_l_per_100km?: number | null;
  fuel_pump_price?: number | null;
  fuel_safety_factor?: number | null;
  fuel_disposition?: string | null;
  notes?: string;
  mission_type?: string;
  ref?: string | null;
  viewer_is_trip_driver?: number | boolean | null;
  trip_driver_id?: string | null;
  designated_driver_register_ids?: string[] | null;
  viewer_hr_employee_ids?: string[] | null;
  viewer_driver_register_ids?: string[] | null;
  created_by_name?: string;
  created_at?: string;
  approved_by_name?: string;
  approved_at?: string;
  updated_at?: string;
  rejection_reason?: string;
  trip_id?: string | null;
  trip_checkout_at?: string | null;
  trip_departed_at?: string | null;
  trip_checkin_at?: string | null;
  trip_destination?: string | null;
  trip_departure_location?: string | null;
  assets_being_moved?: number | null;
  linked_manifest_ids?: string | null;
  created_by_id?: string;
  transport_mode?: string | null;
  public_transport_justification?: string | null;
  organization_id?: string;
  pr_links?: MissionPrLink[];
}

function missionApprovalStage(statusRaw: string | undefined): {
  label: string;
  tone: "warning" | "success" | "destructive" | "secondary";
} {
  const s = String(statusRaw || "pending").toLowerCase();
  if (s === "draft") return { label: "Draft", tone: "secondary" };
  if (s === "approved") return { label: "Approved", tone: "success" };
  if (s === "rejected") return { label: "Rejected", tone: "destructive" };
  if (s === "revision_requested") return { label: "Revise requested", tone: "warning" };
  if (s === "cancelled") return { label: "Withdrawn", tone: "secondary" };
  if (s === "pending") return { label: "Pending approval", tone: "warning" };
  return { label: "Pending approval", tone: "secondary" };
}

function MissionApprovalTimeline({ mission }: { mission: PlannedMissionRow }): React.ReactElement {
  const stage = missionApprovalStage(mission.approval_status);
  const created = formatMissionSubmittedAt(mission.created_at);
  const reviewed = mission.approved_at ? new Date(mission.approved_at).toLocaleString() : "";
  const maybeResubmitted =
    String(mission.approval_status || "").toLowerCase() === "pending" &&
    !!mission.updated_at &&
    !!mission.created_at &&
    mission.updated_at !== mission.created_at;

  return (
    <div className="rounded-md border border-zinc-200 bg-zinc-50/60 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-zinc-700 uppercase tracking-wide">Approval timeline</span>
        <Badge variant={stage.tone}>{stage.label}</Badge>
      </div>
      <div className="mt-1.5 text-xs text-zinc-700 space-y-0.5">
        <div>
          <span className="font-medium text-zinc-600">Submitted:</span> {created || "—"}
          {mission.created_by_name ? ` by ${mission.created_by_name}` : ""}
        </div>
        {maybeResubmitted && (
          <div>
            <span className="font-medium text-zinc-600">Resubmitted:</span>{" "}
            {formatMissionSubmittedAt(mission.updated_at) || "—"}
          </div>
        )}
        {reviewed && (
          <div>
            <span className="font-medium text-zinc-600">
              {stage.label === "Approved" ? "Approved" : stage.label === "Rejected" ? "Rejected" : "Reviewed"}:
            </span>{" "}
            {reviewed}
            {mission.approved_by_name ? ` by ${mission.approved_by_name}` : ""}
          </div>
        )}
      </div>
    </div>
  );
}

function MissionManifestLinker({ mission, onChanged }: { mission: PlannedMissionRow; onChanged: () => void }): React.ReactElement {
  const [manifestId, setManifestId] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const linked = useMemo<string[]>(() => {
    try {
      const parsed = JSON.parse(String(mission.linked_manifest_ids || "[]")) as unknown;
      return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
    } catch {
      return [];
    }
  }, [mission.linked_manifest_ids]);

  async function addLink(): Promise<void> {
    const id = manifestId.trim();
    if (!id) return;
    if (linked.includes(id)) {
      setErr("That manifest is already linked.");
      return;
    }
    setSaving(true);
    setErr("");
    const res = await fetch(`/api/missions/${mission.id}`, {
      method: "PATCH",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify({ linkedManifestIds: [...linked, id] }),
    });
    setSaving(false);
    if (res.ok) {
      setManifestId("");
      onChanged();
    } else {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      setErr(j.error || "Could not link manifest.");
    }
  }

  async function removeLink(id: string): Promise<void> {
    setSaving(true);
    setErr("");
    const res = await fetch(`/api/missions/${mission.id}`, {
      method: "PATCH",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify({ linkedManifestIds: linked.filter((x) => x !== id) }),
    });
    setSaving(false);
    if (res.ok) onChanged();
  }

  return (
    <div className="rounded-md border border-blue-200 bg-blue-50/40 px-3 py-2 space-y-2">
      <div className="text-xs font-semibold text-zinc-700 uppercase tracking-wide">AM loadout manifest</div>
      <p className="text-[11px] text-zinc-600">
        This mission moves assets. Link at least one AM loadout manifest (paste the manifest document
        id from <a href="https://am.1pwrafrica.com/loadout" target="_blank" rel="noreferrer" className="text-blue-700 underline">AM</a>) before trip checkout.
      </p>
      {linked.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {linked.map((id) => (
            <li key={id} className="inline-flex items-center gap-1 rounded-full border border-zinc-200 bg-white px-2 py-0.5 text-xs">
              <a href={`https://am.1pwrafrica.com/loadout/view.php?id=${encodeURIComponent(id)}`} target="_blank" rel="noreferrer" className="text-blue-700 hover:underline">
                {id}
              </a>
              <button type="button" aria-label={`Unlink ${id}`} onClick={() => void removeLink(id)} disabled={saving} className="text-zinc-400 hover:text-red-600">✕</button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <input
          type="text"
          value={manifestId}
          onChange={(e) => setManifestId(e.target.value)}
          placeholder="AM manifest document id"
          className="h-9 flex-1 rounded-lg border border-zinc-200 px-2 text-sm"
        />
        <Button type="button" size="sm" disabled={!manifestId.trim() || saving} onClick={() => void addLink()}>
          {saving ? "Saving…" : "Link"}
        </Button>
      </div>
      {err && <p className="text-[11px] text-red-700">{err}</p>}
    </div>
  );
}

function TransportModeChangePanel({ mission, canApprove, onChanged }: { mission: PlannedMissionRow; canApprove: boolean; onChanged: () => void }): React.ReactElement {
  const [requests, setRequests] = useState<Array<{ id: string; requested_mode: string; reason: string; status: string; created_at: string; reviewed_by_name?: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<"public_transport" | "third_party" | "personal_vehicle">("public_transport");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    const res = await fetch(`/api/missions/${mission.id}/transport-mode-change`, { headers: await jsonHeadersWithBearer() });
    const j = (await res.json().catch(() => ({}))) as { requests?: typeof requests };
    setRequests(Array.isArray(j.requests) ? j.requests : []);
    setLoading(false);
  }, [mission.id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(): Promise<void> {
    if (reason.trim().length < 20) {
      setErr("Reason must be at least 20 characters.");
      return;
    }
    setSaving(true);
    setErr("");
    const res = await fetch(`/api/missions/${mission.id}/transport-mode-change`, {
      method: "POST",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify({ action: "request", requestedMode: mode, reason: reason.trim() }),
    });
    setSaving(false);
    if (res.ok) {
      setReason("");
      void load();
      onChanged();
    } else {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      setErr(j.error || "Could not submit request.");
    }
  }

  async function review(reqId: string, action: "approve" | "reject"): Promise<void> {
    const reviewReason = window.prompt(action === "approve" ? "Approval note (optional)" : "Rejection reason (optional)") || "";
    const res = await fetch(`/api/missions/${mission.id}/transport-mode-change`, {
      method: "POST",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify({ action, requestId: reqId, reviewReason }),
    });
    if (res.ok) {
      void load();
      onChanged();
    }
  }

  return (
    <div className="rounded-md border border-amber-200 bg-amber-50/40 px-3 py-2 space-y-2">
      <div className="text-xs font-semibold text-zinc-700 uppercase tracking-wide">Alternate transport</div>
      <p className="text-[11px] text-zinc-600">
        No vehicle available for this mission? Request a switch to public / third-party / personal
        transport. Management must approve before the mission's transport mode changes.
      </p>
      {requests.length > 0 && (
        <ul className="space-y-1">
          {requests.map((r) => (
            <li key={r.id} className="rounded border border-zinc-200 bg-white px-2 py-1.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium capitalize">{r.requested_mode.replace("_", " ")}</span>
                <Badge variant={r.status === "approved" ? "success" : r.status === "rejected" ? "destructive" : "warning"} className="text-[10px] capitalize">
                  {r.status}
                </Badge>
              </div>
              <div className="text-zinc-600 mt-0.5">{r.reason}</div>
              {r.status === "pending" && canApprove && (
                <div className="flex gap-2 mt-1">
                  <Button type="button" size="sm" className="h-6 text-[11px] bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => void review(r.id, "approve")}>Approve</Button>
                  <Button type="button" size="sm" variant="outline" className="h-6 text-[11px] text-red-700 border-red-200" onClick={() => void review(r.id, "reject")}>Reject</Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="grid gap-2 sm:grid-cols-3">
        <select
          value={mode}
          onChange={(e) => setMode(e.target.value as typeof mode)}
          className="h-9 rounded-lg border border-zinc-200 bg-white px-2 text-xs"
        >
          <option value="public_transport">Public transport</option>
          <option value="third_party">Third-party</option>
          <option value="personal_vehicle">Personal vehicle</option>
        </select>
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Why alternate transport is needed (min 20 chars)…"
          rows={2}
          className="sm:col-span-2 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-xs"
        />
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" disabled={saving || reason.trim().length < 20} onClick={() => void submit()}>
          {saving ? "Submitting…" : "Request change"}
        </Button>
        {err && <span className="text-[11px] text-red-700">{err}</span>}
        {loading && <span className="text-[11px] text-zinc-400">Loading…</span>}
      </div>
    </div>
  );
}

function FleetMissionReserveRow({
  mission: m,
  onReserved,
}: {
  mission: PlannedMissionRow;
  onReserved: () => void;
}) {
  const [candidates, setCandidates] = useState<
    Array<{
      id: string;
      code: string;
      make: string;
      model: string;
      status?: string;
      pool?: string;
      current_location?: string;
      localityRequired?: boolean;
      localityDistanceKm?: number | null;
      mechanicalInspectionOnFile?: boolean;
      localityReason?: string;
    }>
  >([]);
  const [loading, setLoading] = useState(true);
  const [vehicleId, setVehicleId] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [canOverrideInspection, setCanOverrideInspection] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!m.trip_id) {
      return () => {
        cancelled = true;
      };
    }
    setLoading(true);
    setErr("");
    void (async () => {
      const res = await fetch(`/api/missions/${m.id}/reserve-candidates`, {
        headers: await jsonHeadersWithBearer(),
      });
      const j = (await res.json().catch(() => ({}))) as {
        candidates?: typeof candidates;
        error?: string;
        canOverrideInspection?: boolean;
      };
      if (!cancelled) {
        setCanOverrideInspection(!!j.canOverrideInspection);
        setCandidates(res.ok && Array.isArray(j.candidates) ? j.candidates : []);
        if (!res.ok) setErr(j.error || "Could not load vehicles.");
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [m.id, m.trip_id]);

  const assigned = !!(m.assigned_vehicle_id || m.assigned_vehicle_code);
  const inactive = m.lifecycle_status && m.lifecycle_status !== "active";

  async function reserve(): Promise<void> {
    if (!vehicleId) return;
    const reason = overrideReason.trim();
    if (reason.length > 0 && reason.length < 8) {
      setErr("Override reason must be at least 8 characters. Lengthen it or clear the box, then allocate again.");
      return;
    }
    setSaving(true);
    setErr("");
    const res = await fetch(`/api/missions/${m.id}/reserve-vehicle`, {
      method: "POST",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify(reserveVehicleBody(vehicleId, reason)),
    });
    setSaving(false);
    if (res.ok) {
      setVehicleId("");
      setOverrideReason("");
      onReserved();
      return;
    }
    const j = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
    setErr(j.error ? `Not allocated: ${j.error}` : `Could not reserve vehicle (HTTP ${res.status}).`);
  }

  if (assigned) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="text-zinc-700">
          <span className="text-zinc-500">Reserved: </span>
          <strong className="text-emerald-800">{m.assigned_vehicle_code || m.assigned_vehicle_id}</strong>
        </span>
        {m.assigned_vehicle_id && (
          <Link
            href={`/vehicle-checks?missionId=${encodeURIComponent(m.id)}&tripId=${encodeURIComponent(m.trip_id || "")}&vehicleId=${encodeURIComponent(m.assigned_vehicle_id)}&returnTo=${encodeURIComponent("/vehicle-requests")}`}
            className="inline-flex h-8 items-center rounded-md border border-blue-200 bg-white px-3 text-xs font-medium text-blue-700 hover:bg-blue-50"
          >
            Start vehicle check
          </Link>
        )}
      </div>
    );
  }

  if (inactive) {
    return (
      <span className="text-xs text-amber-800">
        Mission not active ({m.lifecycle_status}). Reactivate before reserving.
      </span>
    );
  }

  if (!m.trip_id) {
    return (
      <div className="space-y-2 border-t border-zinc-100 pt-2">
        <MissionNextOwnerBanner mission={m} />
      </div>
    );
  }

  return (
    <div className="space-y-2 pt-1 border-t border-zinc-100">
      <MissionNextOwnerBanner mission={m} />
      <div className="space-y-2">
        <div className="min-w-[200px] flex-1">
          <p className="text-xs font-medium text-zinc-600 mb-1">Select vehicle</p>
          {loading ? (
            <p className="text-sm text-zinc-500">Loading vehicles…</p>
          ) : candidates.length === 0 ? (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              No {m.required_vehicle_class || "matching"} vehicles to allocate
              {String(m.departure_date || "").slice(0, 10) === new Date().toISOString().slice(0, 10)
                ? ". A trip leaving today only lists vehicles whose status is operational."
                : " for this departure date and class."}
            </p>
          ) : (
            <ul className="space-y-1.5" role="listbox" aria-label="Vehicles to allocate">
              {candidates.map((v) => {
                const selected = vehicleId === v.id;
                const needsInsp = v.localityRequired && !v.mechanicalInspectionOnFile;
                return (
                  <li key={v.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={saving}
                      onClick={() => setVehicleId(v.id)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm touch-manipulation ${
                        selected ? "border-emerald-600 bg-emerald-50" : "border-zinc-200 bg-white"
                      }`}
                    >
                      <span>
                        <span className="font-medium text-zinc-900">{v.code}</span>
                        <span className="text-zinc-600"> — {v.make} {v.model}</span>
                        {needsInsp ? <span className="block text-[11px] text-amber-800">Mechanical inspection required</span> : null}
                      </span>
                      <span className="shrink-0 text-[11px] text-zinc-500">{v.status || ""}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {(() => {
            const sel = candidates.find((c) => c.id === vehicleId);
            if (!sel) return null;
            if (sel.localityRequired && !sel.mechanicalInspectionOnFile) {
              return (
                <p className="mt-1 text-[11px] text-amber-800">
                  {canOverrideInspection
                    ? `${sel.localityReason || `Destination is ${Math.round(sel.localityDistanceKm ?? 0)} km from HQ (outside 50 km). A passing detailed mechanical inspection newer than this vehicle's last deployment is required.`} You can override: enter a reason (8+ characters) below, then Allocate.`
                    : `Destination is ${Math.round(sel.localityDistanceKm ?? 0)} km from HQ (outside 50 km). Record a passing inspection first (Inspections → + New inspection → Detailed mechanical), then allocate. Only a manager / fleet lead of this organization, an HR vehicle allocator, or superadmin can override.`}
                </p>
              );
            }
            if (sel.localityRequired && sel.mechanicalInspectionOnFile) {
              return (
                <p className="mt-1 text-[11px] text-emerald-700">
                  {sel.localityReason}
                </p>
              );
            }
            return null;
          })()}
        </div>
        <Button type="button" size="sm" disabled={!vehicleId || saving} onClick={() => void reserve()} className="touch-manipulation">
          {saving ? "Saving…" : "Allocate"}
        </Button>
      </div>
      <div>
        <label className="text-xs font-medium text-zinc-600">
          Override reason (8+ characters, logged)
        </label>
        <p className="text-[11px] text-zinc-500">
          Skipping the outside-50-km inspection: manager / fleet lead of this organization, HR vehicle allocator, or superadmin.
          Overlapping reservation: manager / admin. Registration disc past mission end: PR approver / manager.
        </p>
        <input
          type="text"
          value={overrideReason}
          onChange={(e) => {
            setOverrideReason(e.target.value);
            if (err) setErr("");
          }}
          placeholder="Required when: overlapping reservation, registration disc past mission end, or an outside-50-km allocation lacks a post-deployment mechanical inspection"
          className="mt-0.5 h-9 w-full rounded-lg border border-zinc-200 px-2 text-sm"
        />
        {overrideReason.trim().length > 0 && overrideReason.trim().length < 8 && (
          <p className="mt-0.5 text-[11px] text-amber-800">
            {8 - overrideReason.trim().length} more character(s) needed; a shorter reason is not accepted.
          </p>
        )}
      </div>
      {err && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          {err}
        </p>
      )}
    </div>
  );
}

function missionCardTitle(m: PlannedMissionRow): string {
  return (m.title?.trim() || m.destination || m.ref || m.id).slice(0, 120);
}

function MissionShapeBadges({ mission: m }: { mission: PlannedMissionRow }): React.ReactElement {
  const crew = typeof m.crew_size === "number" && m.crew_size > 0 ? m.crew_size : null;
  return (
    <>
      <Badge variant="secondary" className="text-[10px]">{tripShapeLabel(m.trip_shape)}</Badge>
      {m.required_vehicle_class && (
        <Badge variant="secondary" className="text-[10px]">
          {ASSET_CLASS_LABELS[m.required_vehicle_class as AssetClass] ?? m.required_vehicle_class}
        </Badge>
      )}
      {crew != null && <Badge variant="secondary" className="text-[10px]">{crew} pax</Badge>}
    </>
  );
}

/**
 * Collapsed-by-default mission card used inside the tile modals. The header
 * always shows title, route/dates, the submission date + HH:MM (CAT) and the
 * possible-duplicate hint; `actions` (e.g. Approve/Revise/Reject) stay visible
 * when collapsed; `children` render only when expanded.
 */
function MissionRequestCard({
  mission: m,
  tileKey,
  expanded,
  onToggle,
  duplicateCount = 0,
  submittedTestId = "mission-submitted-at",
  duplicateTestId = "mission-duplicate-hint",
  duplicateTitle = "Same requester, origin and destination with overlapping dates. Compare submission times before approving.",
  badges,
  note,
  actions,
  statusLine,
  nextAction,
  children,
}: {
  mission: PlannedMissionRow;
  tileKey: RequestTileKey;
  expanded: boolean;
  onToggle: () => void;
  duplicateCount?: number;
  submittedTestId?: string;
  duplicateTestId?: string;
  duplicateTitle?: string;
  badges?: React.ReactNode;
  note?: string;
  actions?: React.ReactNode;
  statusLine?: React.ReactNode;
  nextAction?: React.ReactNode;
  children?: React.ReactNode;
}): React.ReactElement {
  return (
    <div
      id={missionCardDomId(tileKey, m.id)}
      data-testid="mission-request-card"
      data-mission-id={m.id}
      data-expanded={expanded ? "true" : "false"}
      className={cn(
        "scroll-mt-2 rounded-lg border bg-white text-sm shadow-sm",
        expanded ? "border-zinc-400" : "border-zinc-200"
      )}
    >
      <button
        type="button"
        className="w-full px-3 py-2.5 text-left touch-manipulation"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 font-medium text-zinc-900 break-words">{missionCardTitle(m)}</div>
          <span className="shrink-0 pt-0.5 text-[11px] text-zinc-400" aria-hidden>
            {expanded ? "Hide ▲" : "Details ▼"}
          </span>
        </div>
        <div className="mt-0.5"><RefTag reference={m.ref} id={m.id} /></div>
        {statusLine && (
          <div className="mt-0.5 text-xs text-zinc-500" data-testid="row-status">
            {statusLine}
          </div>
        )}
        {badges && <div className="mt-1 flex flex-wrap gap-1">{badges}</div>}
        <div className="mt-1 text-xs text-zinc-600">
          {missionOriginLabel(m)} → {m.destination || "—"} · {m.departure_date || "—"}
          {m.return_date ? ` → ${m.return_date}` : ""}
        </div>
        <div className="mt-0.5 text-xs text-zinc-500" data-testid={submittedTestId}>
          Submitted <span className="font-medium text-zinc-700">{formatMissionSubmittedAt(m.created_at) || "—"}</span>
          {m.created_by_name ? ` · ${m.created_by_name}` : ""}
        </div>
        {duplicateCount > 0 && (
          <div
            className="mt-1 inline-flex items-center rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-900"
            data-testid={duplicateTestId}
            title={duplicateTitle}
          >
            {possibleDuplicateHint(duplicateCount)}
          </div>
        )}
        {note && <div className="mt-1 text-[11px] text-amber-800">{note}</div>}
      </button>
      {(actions || nextAction) && (
        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 px-3 py-2" data-testid="next-action-bar">
          {nextAction}
          {actions}
        </div>
      )}
      {expanded && children && <div className="space-y-3 border-t border-zinc-100 px-3 py-3">{children}</div>}
    </div>
  );
}

function MissionDetailsList({ mission: m }: { mission: PlannedMissionRow }): React.ReactElement {
  const row = (label: string, value: React.ReactNode, wide = false) => (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <dt className="text-zinc-500 uppercase tracking-wide">{label}</dt>
      <dd className="text-zinc-900 mt-0.5 whitespace-pre-wrap break-words">{value || "—"}</dd>
    </div>
  );
  return (
    <dl className="grid gap-2 text-xs text-zinc-700 sm:grid-cols-2">
      {row("Created by", m.created_by_name)}
      {row("Created", formatMissionSubmittedAt(m.created_at))}
      {row("Mission type", m.mission_type)}
      {row("Trip shape", tripShapeLabel(m.trip_shape))}
      {row("Origin", missionOriginLabel(m))}
      {row("Destination", m.destination)}
      {row("Passengers", m.passengers)}
      {row("Reference", <RefTag reference={m.ref} id={m.id} />)}
      {row("Planned route", missionRouteSummary(m), true)}
      {row("Fuel budget", missionFuelSummary(m), true)}
      {row("Loadout / equipment", m.loadout_summary, true)}
      {row("Notes", m.notes, true)}
    </dl>
  );
}

export default function VehicleRequestsPage() {
  const { organizationId, user } = useAuth();
  const { active, trackId, stepIndex } = useTutorial();
  const searchParams = useSearchParams();
  const [requests, setRequests] = useState<RequestRow[]>([]);
  const [pool, setPool] = useState<PoolData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [requestNotice, setRequestNotice] = useState<string | null>(null);
  const [view, setView] = useState<"requests" | "pool">("requests");
  const [listStatusFilter, setListStatusFilter] = useState<string | null>(null);
  const [detailRequest, setDetailRequest] = useState<RequestRow | null>(null);
  const [missionPerms, setMissionPerms] = useState<{
    canApprove: boolean;
    canFullEdit: boolean;
    canAllocateVehicle: boolean;
    canArbitrateCapacity?: boolean;
  } | null>(null);
  const [approvedMissionsFleet, setApprovedMissionsFleet] = useState<PlannedMissionRow[]>([]);
  const [arbitrationDate, setArbitrationDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [arbitrationRows, setArbitrationRows] = useState<PlannedMissionRow[]>([]);
  const [shortfalls, setShortfalls] = useState<CapacityShortfall[]>([]);
  const [pendingMissions, setPendingMissions] = useState<PlannedMissionRow[]>([]);
  // Tile grid + modals (2026-10-19). One expanded card at a time inside the open modal.
  const [expandedMissionId, setExpandedMissionId] = useState<string | null>(null);
  const [openTile, setOpenTile] = useState<RequestTileKey | null>(null);
  const [modalFilter, setModalFilter] = useState("");
  const [myMissions, setMyMissions] = useState<PlannedMissionRow[]>([]);
  const [closedMissions, setClosedMissions] = useState<PlannedMissionRow[]>([]);
  const [pendingLoaded, setPendingLoaded] = useState(false);
  const [editMissionRequest, setEditMissionRequest] = useState<{ id: string; nonce: number } | null>(null);

  const roleLooksFleet =
    !!user &&
    (user.role === "fleet_lead" ||
      user.role === "manager" ||
      user.role === "admin" ||
      user.role === "superadmin");
  const canFullEdit = missionPerms?.canFullEdit ?? roleLooksFleet;
  const canApproveMission = missionPerms?.canApprove ?? roleLooksFleet;
  const canAllocateVehicle = missionPerms?.canAllocateVehicle ?? (user?.role === "fleet_lead" || user?.role === "superadmin");
  const t = useT();
  const todayYmd = new Date().toISOString().slice(0, 10);
  const nextPerms = {
    canApprove: canApproveMission,
    canAllocateVehicle,
    canArbitrateCapacity: !!missionPerms?.canArbitrateCapacity,
    canFleetManage: canFullEdit,
  };

  const refetchApprovedMissionsFleet = useCallback(async () => {
    const headers = await jsonHeadersWithBearer();
    const res = await fetch(
      `/api/missions?org=${encodeURIComponent(organizationId)}&status=planned&approvalStatus=approved`,
      { headers }
    );
    if (!res.ok) return;
    const j = (await res.json()) as PlannedMissionRow[];
    setApprovedMissionsFleet(Array.isArray(j) ? j : []);
  }, [organizationId]);

  const refetchPendingMissions = useCallback(async (): Promise<PlannedMissionRow[]> => {
    if (!canApproveMission) return [];
    const headers = await jsonHeadersWithBearer();
    const res = await fetch(
      `/api/missions?org=${encodeURIComponent(organizationId)}&status=planned&approvalStatus=pending`,
      { headers }
    );
    if (!res.ok) return [];
    const j = (await res.json()) as PlannedMissionRow[];
    // API orders by departure_date; approvers need the newest submission first.
    const rows = sortMissionsNewestFirst(Array.isArray(j) ? j : []);
    setPendingMissions(rows);
    setPendingLoaded(true);
    return rows;
  }, [canApproveMission, organizationId]);

  const pendingDuplicateCounts = useMemo(
    () => countSimilarPendingMissions(pendingMissions),
    [pendingMissions]
  );

  /** The signed-in user's own missions (any approval state) for the "My requests" tile. */
  const loadMyMissions = useCallback(async (): Promise<void> => {
    if (!user?.id) {
      setMyMissions([]);
      return;
    }
    try {
      const headers = await jsonHeadersWithBearer();
      const res = await fetch(
        `/api/missions?org=${encodeURIComponent(organizationId)}&status=planned&approvalStatus=all&createdByMe=true`,
        { headers }
      );
      if (!res.ok) return;
      const raw = (await res.json()) as PlannedMissionRow[];
      const rows = Array.isArray(raw) ? raw : [];
      setMyMissions(sortMissionsNewestFirst(rows));
    } catch {
      /* keep the last good list */
    }
  }, [organizationId, user?.id]);

  /** Org-wide rejected / withdrawn missions for approvers ("Rejected / withdrawn" tile). */
  const refetchClosedMissions = useCallback(async (): Promise<void> => {
    if (!canApproveMission) {
      setClosedMissions([]);
      return;
    }
    try {
      const headers = await jsonHeadersWithBearer();
      const lists = await Promise.all(
        ["rejected", "cancelled"].map(async (a) => {
          const res = await fetch(
            `/api/missions?org=${encodeURIComponent(organizationId)}&status=all&approvalStatus=${a}`,
            { headers }
          );
          if (!res.ok) return [] as PlannedMissionRow[];
          const j = (await res.json()) as PlannedMissionRow[];
          return Array.isArray(j) ? j : [];
        })
      );
      setClosedMissions(lists.flat());
    } catch {
      /* keep the last good list */
    }
  }, [canApproveMission, organizationId]);

  useEffect(() => {
    void loadMyMissions();
  }, [loadMyMissions]);

  useEffect(() => {
    void refetchClosedMissions();
  }, [refetchClosedMissions]);

  async function withdrawMyMission(missionId: string): Promise<void> {
    const ok = window.confirm(
      "Withdraw this mission request?\n\nIt stays on record as withdrawn and leaves the approver queue. You can file a new mission later if plans change."
    );
    if (!ok) return;
    const res = await fetch(`/api/missions/${missionId}`, {
      method: "PATCH",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify({ action: "withdraw" }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      window.alert(err.error || "Could not withdraw mission.");
      return;
    }
    setRequestNotice("Mission withdrawn. It no longer waits for management approval.");
    setExpandedMissionId((prev) => (prev === missionId ? null : prev));
    void loadMyMissions();
    void refetchPendingMissions();
    void refetchClosedMissions();
  }

  const resubmitReview = useMissionSubmissionReview(editMyMission);

  async function resubmitMyMission(missionId: string): Promise<void> {
    const ok = window.confirm(
      "Resubmit this mission for management approval now? Make sure required changes are complete."
    );
    if (!ok) return;
    const headers = await jsonHeadersWithBearer();
    const res = await resubmitReview.submit((duplicateReview) => fetch(`/api/missions/${missionId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ action: "resubmit", duplicateReview }),
    }));
    if (!res) return;
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      window.alert(err.error || "Could not resubmit mission.");
      return;
    }
    setRequestNotice("Mission resubmitted for management approval.");
    void loadMyMissions();
    void refetchPendingMissions();
  }

  /** Edit opens the mission form with this request loaded (the form owns the editing UI). */
  function editMyMission(missionId: string): void {
    setOpenTile(null);
    setExpandedMissionId(null);
    setView("requests");
    setShowForm(true);
    setEditMissionRequest((prev) => ({ id: missionId, nonce: (prev?.nonce ?? 0) + 1 }));
  }

  const loadData = useCallback(() => {
    setIsLoading(true);
    setLoadError(null);
    Promise.all([
      fetch(`/api/vehicle-requests?org=${organizationId}`).then(async (r) => {
        const j: unknown = await r.json();
        return { ok: r.ok, j };
      }),
      fetch(`/api/vehicle-requests/pool?org=${organizationId}`).then(async (r) => {
        const j: unknown = await r.json();
        return { ok: r.ok, j };
      }),
    ])
      .then(([{ ok: okReq, j: reqsRaw }, { ok: okPool, j: poolRaw }]) => {
        setRequests(Array.isArray(reqsRaw) ? reqsRaw : []);
        const poolOk =
          okPool &&
          poolRaw &&
          typeof poolRaw === "object" &&
          poolRaw !== null &&
          "pools" in poolRaw;
        setPool(poolOk ? (poolRaw as PoolData) : null);
        if (!okReq || !okPool) {
          const e1 =
            !okReq && reqsRaw && typeof reqsRaw === "object" && "error" in reqsRaw
              ? String((reqsRaw as { error: string }).error)
              : null;
          const e2 =
            !okPool && poolRaw && typeof poolRaw === "object" && "error" in poolRaw
              ? String((poolRaw as { error: string }).error)
              : null;
          setLoadError([e1, e2].filter(Boolean).join(" · ") || "Could not load data");
        }
        setIsLoading(false);
      })
      .catch(() => {
        setRequests([]);
        setPool(null);
        setLoadError("Network error");
        setIsLoading(false);
      });
  }, [organizationId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const reloadShortfalls = useCallback(async () => {
    const headers = await jsonHeadersWithBearer();
    const res = await fetch(
      `/api/missions/capacity-shortfall?org=${encodeURIComponent(organizationId)}`,
      { headers }
    );
    if (!res.ok) {
      setShortfalls([]);
      return;
    }
    const j = (await res.json()) as { shortfalls?: CapacityShortfall[] };
    setShortfalls(Array.isArray(j.shortfalls) ? j.shortfalls : []);
  }, [organizationId]);

  useEffect(() => {
    if (!canAllocateVehicle && !missionPerms?.canArbitrateCapacity) return;
    void reloadShortfalls();
  }, [canAllocateVehicle, missionPerms?.canArbitrateCapacity, reloadShortfalls]);

  const arbitrationDateActive = shortfalls.some((s) => s.departure_date === arbitrationDate)
    ? arbitrationDate
    : shortfalls[0]?.departure_date || arbitrationDate;

  async function reportCapacityShortfall(date: string, action: "flag" | "clear"): Promise<void> {
    const message =
      action === "flag"
        ? `Tell management there is no vehicle left to allocate on ${date}? They will choose which mission is deferred or cancelled.`
        : `Withdraw the vehicle-shortage report for ${date}? Management will no longer see that day for arbitration.`;
    if (!window.confirm(message)) return;
    const headers = await jsonHeadersWithBearer();
    const res = await fetch("/api/missions/capacity-shortfall", {
      method: "POST",
      headers,
      body: JSON.stringify({ org: organizationId, departureDate: date, action }),
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      window.alert(j.error || "Could not update the shortage report.");
      return;
    }
    await reloadShortfalls();
  }

  async function patchMissionArbitration(
    missionId: string,
    action: "defer" | "cancel_capacity" | "reactivate"
  ): Promise<void> {
    const reason =
      window.prompt(
        action === "reactivate"
          ? "Reason for reactivation (at least 4 characters):"
          : "Management decision — reason (at least 4 characters):",
        action === "reactivate" ? "Reactivated for operations" : ""
      )?.trim() ?? "";
    if (reason.length < 4) {
      if (reason.length > 0) window.alert("Reason must be at least 4 characters.");
      return;
    }
    const headers = await jsonHeadersWithBearer();
    const res = await fetch(`/api/missions/${missionId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ action, reason }),
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      window.alert(j.error || "Update failed");
      return;
    }
    void loadData();
    const q = await fetch(
      `/api/missions/arbitration-queue?org=${encodeURIComponent(organizationId)}&date=${encodeURIComponent(arbitrationDate)}`,
      { headers }
    );
    if (q.ok) {
      const j2 = (await q.json()) as { missions?: PlannedMissionRow[] };
      setArbitrationRows(Array.isArray(j2.missions) ? j2.missions : []);
    }
    void refetchApprovedMissionsFleet();
  }

  async function patchMissionApproval(
    missionId: string,
    action: "approve" | "reject" | "revise"
  ): Promise<void> {
    const reason =
      action === "reject"
        ? window.prompt("Rejection reason (optional):") ?? ""
        : action === "revise"
          ? window.prompt("What should the requestor revise? (required, 8+ chars)") ?? ""
          : "";
    if (action === "revise" && reason.trim().length < 8) {
      window.alert("Provide clear revision feedback (at least 8 characters).");
      return;
    }
    const headers = await jsonHeadersWithBearer();
    const res = await fetch(`/api/missions/${missionId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        action,
        ...(action === "reject" ? { rejectionReason: reason } : {}),
        ...(action === "revise" ? { revisionReason: reason.trim() } : {}),
      }),
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      window.alert(j.error || "Could not update the mission. Refresh and try again.");
      return;
    }
    await refetchPendingMissions();
    setExpandedMissionId((prev) => (prev === missionId ? null : prev));
    void loadData();
    void refetchApprovedMissionsFleet();
    void refetchClosedMissions();
    void loadMyMissions();
  }

  const statusCounts = STATUS_FILTERS.map((p) => ({
    ...p,
    count: countByStatus(requests, p.status),
  }));
  const otherCount = requests.filter((r) => !KNOWN_STATUS.has(r.status)).length;

  const filteredListRequests =
    listStatusFilter === null
      ? requests
      : listStatusFilter === "__other__"
        ? requests.filter((r) => !KNOWN_STATUS.has(r.status))
        : requests.filter((r) => r.status === listStatusFilter);
  // Newest first; created_at may be a zone-less SQLite timestamp (parsed as UTC).
  const sortedListRequests = sortMissionsNewestFirst(filteredListRequests);

  useEffect(() => {
    function onKey(e: KeyboardEvent): void {
      if (e.key === "Escape") setDetailRequest(null);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const headers = await jsonHeadersWithBearer();
      const res = await fetch(
        `/api/me/mission-request-can-approve?org=${encodeURIComponent(organizationId)}`,
        { headers }
      );
      if (!res.ok) {
        if (!cancelled) setMissionPerms(null);
        return;
      }
      const j = (await res.json()) as {
        canApprove?: boolean;
        canFullEdit?: boolean;
        canAllocateVehicle?: boolean;
        canArbitrateCapacity?: boolean;
      };
      if (!cancelled) {
        setMissionPerms({
          canApprove: !!j.canApprove,
          canFullEdit: !!j.canFullEdit,
          canAllocateVehicle: !!j.canAllocateVehicle,
          canArbitrateCapacity: !!j.canArbitrateCapacity,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [organizationId]);


  useEffect(() => {
    if (!canApproveMission) {
      setPendingMissions([]);
      setPendingLoaded(true);
      return;
    }
    void refetchPendingMissions();
  }, [canApproveMission, organizationId, refetchPendingMissions]);

  useEffect(() => {
    void refetchApprovedMissionsFleet();
  }, [refetchApprovedMissionsFleet]);

  useEffect(() => {
    if (!missionPerms?.canArbitrateCapacity) {
      setArbitrationRows([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const headers = await jsonHeadersWithBearer();
      const res = await fetch(
        `/api/missions/arbitration-queue?org=${encodeURIComponent(organizationId)}&date=${encodeURIComponent(arbitrationDateActive)}`,
        { headers }
      );
      if (!res.ok) return;
      const j = (await res.json()) as { missions?: PlannedMissionRow[] };
      if (!cancelled) setArbitrationRows(Array.isArray(j.missions) ? j.missions : []);
    })();
    return () => {
      cancelled = true;
    };
  }, [organizationId, arbitrationDateActive, missionPerms?.canArbitrateCapacity]);

  useEffect(() => {
    if (!active || trackId !== "vehicleRequest") return;
    if (stepIndex >= 4) {
      setShowForm(false);
      setView("pool");
    } else if (stepIndex >= 2) {
      setShowForm(true);
      setView("requests");
    } else {
      setShowForm(false);
      setView("requests");
    }
  }, [active, trackId, stepIndex]);

  useEffect(() => {
    if (!active || trackId !== "fieldDeployment") return;
    setView("requests");
    if (stepIndex >= 1 && stepIndex <= 2) setShowForm(true);
    else setShowForm(false);
  }, [active, trackId, stepIndex]);

  useEffect(() => {
    if (searchParams.get("newMission") !== "1") return;
    setView("requests");
    setShowForm(true);
  }, [searchParams]);

  const pendingCount = (Array.isArray(requests) ? requests : []).filter((r) => r.status === "requested").length;

  // ---- Tile grid (2026-10-19 redesign): one tile per request group, each opens a modal ----
  const activeApproved = approvedMissionsFleet.filter(
    (m) => !m.lifecycle_status || m.lifecycle_status === "active"
  );
  const missionGroups = useMemo(
    () =>
      buildMissionTileGroups({
        pendingForApprover: pendingMissions,
        mine: myMissions,
        approvedOrg: approvedMissionsFleet,
        closedOrg: closedMissions,
        canApprove: canApproveMission,
      }),
    [pendingMissions, myMissions, approvedMissionsFleet, closedMissions, canApproveMission]
  );
  const myDuplicateCounts = useMemo(() => countSimilarPendingMissions(myMissions), [myMissions]);
  const showArbitrationTile = !!missionPerms?.canArbitrateCapacity && shortfalls.length > 0;

  type TileDef = {
    key: RequestTileKey;
    label: string;
    hint: string;
    tone: RequestTileTone;
    count: number;
    pending: number;
    pendingLabel?: string;
    dataTutorial?: string;
    subtitle?: React.ReactNode;
  };
  const missionTile = (
    key: Exclude<RequestTileKey, "arbitration" | "vehicle_requests">,
    rest: Omit<TileDef, "key" | "count" | "pending">
  ): TileDef => ({
    key,
    count: missionGroups[key].length,
    pending: tilePendingCount(key, missionGroups[key]),
    ...rest,
  });
  const tileDefs: TileDef[] = [
    ...(canApproveMission
      ? [
          missionTile("pending_approval", {
            label: "Pending my approval",
            hint: "Approve, revise or reject",
            tone: "amber",
            pendingLabel: "awaiting your approval",
            dataTutorial: "tutorial-vr-pending-approval",
            subtitle:
              "Newest first. Unapproved after 20 days: warning email; after 30 days: rejected automatically. Drivers can only request a vehicle after approval.",
          }),
        ]
      : []),
    missionTile("my_requests", {
      label: "My requests",
      hint: "Your open missions",
      tone: "sky",
      pendingLabel: "awaiting a decision",
      subtitle: "Missions you submitted that are still open. No need to re-file while management has not decided.",
    }),
    missionTile("needs_close_out", {
      label: t("unclosed.tile.label"),
      hint: t("unclosed.tile.hint"),
      tone: "red",
      pendingLabel: t("unclosed.tile.label"),
      dataTutorial: "tutorial-vr-needs-close-out",
      subtitle: t("unclosed.tile.subtitle"),
    }),
    missionTile("awaiting_trip", {
      label: "Approved, awaiting trip",
      hint: "Requestor creates the trip",
      tone: "emerald",
      dataTutorial: "tutorial-vr-create-trip",
      subtitle: `The requestor or designated driver creates the planned trip on Trips. Missions with no trip ${NO_TRIP_EXPIRE_AFTER_DAYS} days after approval are cleared; the requestor is reminded 7, 3 and 1 day before.`,
    }),
    missionTile("awaiting_vehicle", {
      label: canAllocateVehicle ? "Allocate vehicles" : "Awaiting vehicle",
      hint: "Trip exists, no vehicle yet",
      tone: "emerald",
      pendingLabel: "to allocate",
      dataTutorial: "tutorial-vr-fleet-reserve",
      subtitle:
        "These missions have a planned trip. Fleet picks a pool vehicle matching the dates and class. If nothing is left for a date, report it and management decides which mission defers.",
    }),
    missionTile("active", {
      label: "Active (vehicle allocated)",
      hint: "Trip and vehicle in place",
      tone: "zinc",
      subtitle: "Approved missions with a trip and an allocated vehicle.",
    }),
    ...(showArbitrationTile
      ? [
          {
            key: "arbitration" as const,
            label: "Capacity arbitration",
            hint: "No vehicle left on a date",
            tone: "violet" as const,
            count: shortfalls.length,
            pending: shortfalls.length,
            pendingLabel: "dates to decide",
            dataTutorial: "tutorial-vr-arbitration",
            subtitle: "Fleet reported no vehicle left to allocate. Defer or cancel the missions that cannot go.",
          },
        ]
      : []),
    {
      key: "vehicle_requests",
      label: "Driver logistics requests",
      hint: "Pool queue rows",
      tone: "zinc",
      count: requests.length,
      pending: pendingCount,
      pendingLabel: "pending approval",
      subtitle: "Driver requests linked to approved missions. Tap one for details and actions.",
    },
    missionTile("expired", {
      label: "Expired / deferred",
      hint: "Cleared, deferred or cancelled",
      tone: "zinc",
      subtitle: "Approved missions no longer active (no trip in time, deferred, or cancelled for capacity).",
    }),
    missionTile("rejected_withdrawn", {
      label: "Rejected / withdrawn",
      hint: "Closed without a trip",
      tone: "red",
      subtitle: canApproveMission ? "Rejected or withdrawn missions in this organization." : "Your rejected or withdrawn missions.",
    }),
  ];
  const openTileDef = openTile ? tileDefs.find((t) => t.key === openTile) ?? null : null;

  function openTileModal(key: RequestTileKey, expandMissionId?: string | null): void {
    setOpenTile(key);
    setExpandedMissionId(expandMissionId ?? null);
    setModalFilter("");
  }
  const closeTileModal = useCallback(() => {
    setOpenTile(null);
    setExpandedMissionId(null);
  }, []);

  function toggleExpanded(id: string): void {
    setExpandedMissionId((prev) => (prev === id ? null : id));
  }

  function filterMissions(rows: PlannedMissionRow[]): PlannedMissionRow[] {
    const q = modalFilter.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((m) =>
      [m.title, m.destination, m.departure_location, m.created_by_name, m.id]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q))
    );
  }

  function renderModalFilter(total: number): React.ReactNode {
    if (total < 6) return null;
    return (
      <input
        type="search"
        value={modalFilter}
        onChange={(e) => setModalFilter(e.target.value)}
        placeholder="Filter by destination, title or requestor…"
        aria-label="Filter requests"
        className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
      />
    );
  }

  function renderEmpty(text: string): React.ReactNode {
    return <p className="py-8 text-center text-sm text-zinc-500">{text}</p>;
  }

  function renderMissionList(
    key: Exclude<RequestTileKey, "arbitration" | "vehicle_requests">,
    renderCard: (m: PlannedMissionRow) => React.ReactNode,
    emptyText: string
  ): React.ReactNode {
    const all = missionGroups[key];
    const rows = filterMissions(all);
    return (
      <>
        {renderModalFilter(all.length)}
        {rows.length === 0
          ? renderEmpty(modalFilter ? `Nothing matches “${modalFilter}”.` : emptyText)
          : rows.map((m) => <div key={m.id}>{renderCard(m)}</div>)}
      </>
    );
  }

  function missionNext(m: PlannedMissionRow, key: RequestTileKey): NextAction {
    return nextActionFor(
      { ...m, viewer_is_trip_driver: !!m.viewer_is_trip_driver },
      key,
      user ? { id: user.id, role: user.role, email: user.email, name: user.name } : null,
      nextPerms,
      todayYmd
    );
  }

  function needsCloseOutStatusLine(m: PlannedMissionRow): string {
    const n = Number(m.unclosed_days_overdue) || 0;
    const overdue = n === 1 ? t("unclosed.daysOverdueOne") : t("unclosed.daysOverdue").replace("{n}", String(n));
    const stage = unclosedLabelText(
      {
        none: t("unclosed.stage.none"),
        first_sent: t("unclosed.stage.first_sent"),
        archives_in: t("unclosed.stage.archives_in"),
        archives_next_run: t("unclosed.stage.archives_next_run"),
      },
      { labelKey: m.unclosed_label_key ?? "none", daysUntilArchive: m.unclosed_days_until_archive ?? null }
    );
    return `${overdue} · ${t("unclosed.plannedEnd").replace("{date}", m.unclosed_planned_end || "—")} · ${stage}`;
  }

  function missionStatusText(m: PlannedMissionRow): string {
    return t(`requestNext.status.${missionStatusKey(m, todayYmd)}`);
  }

  function renderMissionNext(m: PlannedMissionRow, key: RequestTileKey, onModal?: () => void): React.ReactNode {
    const action = missionNext(m, key);
    return (
      <>
        <NextActionControl action={action} t={t} onModal={onModal} />
        {action.needsCloseOut && (
          <Badge variant="warning" className="text-[10px]">
            {t(action.pastReturn ? "requestNext.status.pastReturn" : "requestNext.needsCloseOut")}
          </Badge>
        )}
      </>
    );
  }

  function focusMissionCard(tile: RequestTileKey, id: string): void {
    setExpandedMissionId(id);
    window.setTimeout(() => document.getElementById(missionCardDomId(tile, id))?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
  }

  function renderTileBody(key: RequestTileKey): React.ReactNode {
    switch (key) {
      case "pending_approval":
        return renderMissionList(
          "pending_approval",
          (m) => (
            <MissionRequestCard
              mission={m}
              tileKey="pending_approval"
              statusLine={missionStatusText(m)}
              expanded={expandedMissionId === m.id}
              onToggle={() => toggleExpanded(m.id)}
              duplicateCount={pendingDuplicateCounts.get(m.id) ?? 0}
              submittedTestId="pending-mission-submitted-at"
              duplicateTestId="pending-mission-duplicate-hint"
              badges={<MissionShapeBadges mission={m} />}
              actions={
                <PendingMissionApprovalActions
                  className="flex flex-wrap gap-2"
                  missionId={m.id}
                  missionLabel={m.title || m.destination || m.id}
                  onApprove={(id) => patchMissionApproval(id, "approve")}
                  onRevise={(id) => patchMissionApproval(id, "revise")}
                  onReject={(id) => patchMissionApproval(id, "reject")}
                />
              }
            >
              <PendingMissionDetailsBoundary missionTitle={m.title || m.destination || m.id}>
                <div className="space-y-3">
                  <MissionPipelineStepper mission={m} />
                  <MissionRouteMap
                    organizationId={organizationId}
                    tripShape={m.trip_shape || "one_way"}
                    height={200}
                    points={missionRoutePoints(m)}
                  />
                  <MissionLifecycleTimeline mission={m} />
                  {!!m.assets_being_moved && (
                    <MissionManifestLinker
                      mission={m}
                      onChanged={() => {
                        void refetchPendingMissions();
                        void refetchApprovedMissionsFleet();
                      }}
                    />
                  )}
                  <TransportModeChangePanel
                    mission={m}
                    canApprove={canApproveMission}
                    onChanged={() => {
                      void refetchPendingMissions();
                      void refetchApprovedMissionsFleet();
                    }}
                  />
                  <MissionDetailsList mission={m} />
                </div>
              </PendingMissionDetailsBoundary>
            </MissionRequestCard>
          ),
          "Nothing is waiting for your approval."
        );
      case "my_requests":
        return (
          <div className="space-y-2" data-testid="my-mission-requests">
            {renderMissionList(
              "my_requests",
              (m) => {
                const stage = missionApprovalStage(m.approval_status);
                const approval = String(m.approval_status || "").toLowerCase();
                const open = approval === "pending" || approval === "revision_requested";
                return (
                  <MissionRequestCard
                    mission={m}
                    tileKey="my_requests"
                    statusLine={missionStatusText(m)}
                    nextAction={renderMissionNext(m, "my_requests", () => void resubmitMyMission(m.id))}
                    expanded={expandedMissionId === m.id}
                    onToggle={() => toggleExpanded(m.id)}
                    duplicateCount={myDuplicateCounts.get(m.id) ?? 0}
                    submittedTestId="my-mission-submitted-at"
                    duplicateTestId="my-mission-duplicate-hint"
                    duplicateTitle="You have another pending request to the same place on overlapping dates. Withdraw the extra one(s) so approvers know which is current."
                    badges={<Badge variant={stage.tone}>{stage.label}</Badge>}
                    actions={
                      open ? (
                        <div className="flex flex-wrap gap-2">
                          {open && (
                            <>
                              <Button type="button" size="sm" variant="outline" onClick={() => editMyMission(m.id)}>
                                Edit
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="text-red-700 border-red-200"
                                onClick={() => void withdrawMyMission(m.id)}
                              >
                                Withdraw
                              </Button>
                            </>
                          )}
                        </div>
                      ) : null
                    }
                  >
                    {approval === "revision_requested" && m.rejection_reason && (
                      <p className="text-xs text-amber-900 whitespace-pre-wrap">
                        <span className="font-medium">Feedback: </span>
                        {m.rejection_reason}
                      </p>
                    )}
                    <MissionPipelineStepper mission={m} />
                    <MissionDetailsList mission={m} />
                  </MissionRequestCard>
                );
              },
              "You have no open mission requests. Use + New mission to file one."
            )}
          </div>
        );
      case "awaiting_trip":
        return renderMissionList(
          "awaiting_trip",
          (m) => {
            const clear = noTripClearDate(m);
            return (
              <MissionRequestCard
                mission={m}
                tileKey="awaiting_trip"
                statusLine={missionStatusText(m)}
                nextAction={renderMissionNext(m, "awaiting_trip")}
                expanded={expandedMissionId === m.id}
                onToggle={() => toggleExpanded(m.id)}
                badges={<MissionShapeBadges mission={m} />}
                note={
                  clear
                    ? String(clear) > new Date().toISOString().slice(0, 10)
                      ? `Cleared on ${clear} if no trip is created by then.`
                      : "Overdue: cleared by the daily check after a final notice to the requestor."
                    : undefined
                }
              >
                <MissionNextOwnerBanner mission={m} />
                <MissionRouteMap
                  organizationId={organizationId}
                  tripShape={m.trip_shape || "one_way"}
                  height={180}
                  points={missionRoutePoints(m)}
                />
                <MissionDetailsList mission={m} />
              </MissionRequestCard>
            );
          },
          "No approved missions are waiting for a trip."
        );
      case "awaiting_vehicle": {
        const all = missionGroups.awaiting_vehicle;
        const rows = filterMissions(all);
        const dates = [...new Set(rows.map((m) => String(m.departure_date || "").slice(0, 10)))].sort().reverse();
        return (
          <>
            {renderModalFilter(all.length)}
            {rows.length === 0 && renderEmpty("No missions are waiting for a vehicle.")}
            {dates.map((date) => {
              const flagged = shortfalls.find((s) => s.departure_date === date);
              return (
                <div key={date} className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <p className="text-xs font-medium text-zinc-600">Departing {date}</p>
                    {canAllocateVehicle &&
                      (flagged ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs text-violet-800">
                            Shortage reported{flagged.flagged_by_name ? ` by ${flagged.flagged_by_name}` : ""}
                          </span>
                          <Button type="button" size="sm" variant="outline" onClick={() => void reportCapacityShortfall(date, "clear")}>
                            Withdraw report
                          </Button>
                        </div>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="text-violet-900 border-violet-200"
                          onClick={() => void reportCapacityShortfall(date, "flag")}
                        >
                          No vehicle left for this date
                        </Button>
                      ))}
                  </div>
                  {rows
                    .filter((m) => String(m.departure_date || "").slice(0, 10) === date)
                    .map((m) => (
                      <MissionRequestCard
                        key={m.id}
                        mission={m}
                        tileKey="awaiting_vehicle"
                        statusLine={missionStatusText(m)}
                        nextAction={renderMissionNext(m, "awaiting_vehicle", () => focusMissionCard("awaiting_vehicle", m.id))}
                        expanded={expandedMissionId === m.id}
                        onToggle={() => toggleExpanded(m.id)}
                        badges={<MissionShapeBadges mission={m} />}
                      >
                        <div className="text-xs text-zinc-600">
                          <span className="font-medium">Route:</span> {missionRouteSummary(m)}
                        </div>
                        <div className="text-xs text-zinc-600">
                          <span className="font-medium">Fuel:</span> {missionFuelSummary(m)}
                          <span className="text-zinc-400"> (recalculated for the reserved vehicle)</span>
                        </div>
                        {canAllocateVehicle ? (
                          <FleetMissionReserveRow
                            mission={m}
                            onReserved={() => {
                              void loadData();
                              void refetchApprovedMissionsFleet();
                            }}
                          />
                        ) : (
                          <MissionNextOwnerBanner mission={m} />
                        )}
                      </MissionRequestCard>
                    ))}
                </div>
              );
            })}
          </>
        );
      }
      case "needs_close_out":
        return renderMissionList(
          "needs_close_out",
          (m) => {
            const closeOutAction = missionNext(m, "needs_close_out");
            const cancel = cancelTripAction({ ...m, viewer_is_trip_driver: !!m.viewer_is_trip_driver });
            return (
              <MissionRequestCard
                mission={{ ...m, ref: m.unclosed_ref ?? m.ref }}
                tileKey="needs_close_out"
                statusLine={needsCloseOutStatusLine(m)}
                nextAction={
                  <>
                    <NextActionControl action={closeOutAction} t={t} />
                    {cancel.allowed && m.unclosed_id && (
                      <CancelTripButton
                        tripId={m.unclosed_id}
                        hasMission
                        onDone={() => {
                          void loadData();
                          void refetchApprovedMissionsFleet();
                        }}
                      />
                    )}
                  </>
                }
                expanded={expandedMissionId === m.id}
                onToggle={() => toggleExpanded(m.id)}
                badges={
                  <>
                    <Badge variant="warning">{t(`unclosed.kind.${m.unclosed_kind === "mission" ? "mission" : "trip"}`)}</Badge>
                    {m.unclosed_kind === "trip" && (
                      <Badge variant="secondary">{t(m.unclosed_departed ? "unclosed.departed" : "unclosed.notDeparted")}</Badge>
                    )}
                  </>
                }
              >
                <MissionDetailsList mission={m} />
              </MissionRequestCard>
            );
          },
          t("unclosed.tile.empty")
        );
      case "active":
        return renderMissionList(
          "active",
          (m) => (
            <MissionRequestCard
              mission={m}
              tileKey="active"
              statusLine={missionStatusText(m)}
              nextAction={renderMissionNext(m, "active")}
              expanded={expandedMissionId === m.id}
              onToggle={() => toggleExpanded(m.id)}
              badges={
                <>
                  {m.assigned_vehicle_code && <Badge variant="success">{m.assigned_vehicle_code}</Badge>}
                  <MissionShapeBadges mission={m} />
                </>
              }
            >
              <MissionNextOwnerBanner mission={m} />
              <MissionPipelineStepper mission={m} />
              <MissionDetailsList mission={m} />
            </MissionRequestCard>
          ),
          "No active missions."
        );
      case "expired":
        return renderMissionList(
          "expired",
          (m) => (
            <MissionRequestCard
              mission={m}
              tileKey="expired"
              statusLine={missionStatusText(m)}
              nextAction={renderMissionNext(m, "expired", () => void patchMissionArbitration(m.id, "reactivate"))}
              expanded={expandedMissionId === m.id}
              onToggle={() => toggleExpanded(m.id)}
              badges={
                <Badge variant="secondary">
                  {String(m.lifecycle_status || "").toLowerCase() === "archived_unclosed"
                    ? t("unclosed.archivedBadge")
                    : String(m.lifecycle_status || "").replace(/_/g, " ")}
                </Badge>
              }
            >
              <MissionDetailsList mission={m} />
            </MissionRequestCard>
          ),
          "No expired or deferred missions."
        );
      case "rejected_withdrawn":
        return renderMissionList(
          "rejected_withdrawn",
          (m) => {
            const withdrawn = String(m.lifecycle_status || "").toLowerCase() === "withdrawn";
            return (
              <MissionRequestCard
                mission={m}
                tileKey="rejected_withdrawn"
                statusLine={missionStatusText(m)}
                nextAction={renderMissionNext(m, "rejected_withdrawn")}
                expanded={expandedMissionId === m.id}
                onToggle={() => toggleExpanded(m.id)}
                badges={
                  <Badge variant={withdrawn ? "secondary" : "destructive"}>
                    {withdrawn ? "Withdrawn" : String(m.approval_status || "rejected").replace(/_/g, " ")}
                  </Badge>
                }
              >
                {m.rejection_reason && (
                  <p className="text-xs text-zinc-700 whitespace-pre-wrap">
                    <span className="font-medium">Reason: </span>
                    {m.rejection_reason}
                  </p>
                )}
                <MissionDetailsList mission={m} />
              </MissionRequestCard>
            );
          },
          "No rejected or withdrawn missions."
        );
      case "arbitration":
        return (
          <div className="space-y-3">
            <div>
              <label className="text-xs font-medium text-zinc-600 block mb-1">Departure date fleet reported</label>
              <select
                value={arbitrationDateActive}
                onChange={(e) => setArbitrationDate(e.target.value)}
                className="h-10 w-full rounded-lg border border-zinc-200 px-2 text-sm bg-white sm:w-auto"
              >
                {shortfalls.map((s) => (
                  <option key={s.departure_date} value={s.departure_date}>
                    {s.departure_date}
                    {s.flagged_by_name ? ` — ${s.flagged_by_name}` : ""}
                  </option>
                ))}
              </select>
            </div>
            {!shortfalls.some((s) => s.departure_date === arbitrationDateActive) ? (
              <p className="text-sm text-zinc-600">Fleet has not reported a vehicle shortage for this date.</p>
            ) : arbitrationRows.length === 0 ? (
              <p className="text-sm text-zinc-600">No approved missions on this date.</p>
            ) : (
              <ul className="space-y-2">
                {arbitrationRows.map((m) => {
                  const arbActive = !m.lifecycle_status || m.lifecycle_status === "active";
                  return (
                    <li key={m.id} className="space-y-2 rounded-lg border border-violet-100 bg-white px-3 py-2 text-sm">
                      <div className="min-w-0">
                        <span className="font-medium text-zinc-900">{(m.title || m.destination).slice(0, 72)}</span>
                        <RefTag reference={m.ref} id={m.id} className="ml-2" />
                        <div className="text-xs text-zinc-500" data-testid="row-status">{missionStatusText(m)}</div>
                        {!arbActive && (
                          <Badge variant="warning" className="ml-2 text-[10px] align-middle">
                            {String(m.lifecycle_status).replace(/_/g, " ")}
                          </Badge>
                        )}
                        <div className="text-xs text-zinc-500">
                          {m.departure_date}
                          {m.assigned_vehicle_code ? ` · ${m.assigned_vehicle_code}` : " · no vehicle"} · Submitted{" "}
                          {formatMissionSubmittedAt(m.created_at) || "—"}
                        </div>
                        <div className="text-xs text-zinc-600 mt-1">
                          {tripShapeLabel(m.trip_shape)} · {missionRouteSummary(m)}
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {arbActive ? (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="text-amber-900 border-amber-200"
                              onClick={() => void patchMissionArbitration(m.id, "defer")}
                            >
                              Defer
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="text-red-800 border-red-200"
                              onClick={() => void patchMissionArbitration(m.id, "cancel_capacity")}
                            >
                              Cancel (capacity)
                            </Button>
                          </>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            className="bg-emerald-600 hover:bg-emerald-700 text-white"
                            onClick={() => void patchMissionArbitration(m.id, "reactivate")}
                          >
                            Reactivate
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      case "vehicle_requests":
        return (
          <>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter by status">
              <button
                type="button"
                onClick={() => setListStatusFilter(null)}
                className={cn(
                  "rounded-full border px-3 py-1.5 text-xs font-medium touch-manipulation",
                  listStatusFilter === null ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-200 bg-white text-zinc-600"
                )}
              >
                All ({requests.length})
              </button>
              {statusCounts.map(({ status, label, count }) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => setListStatusFilter((prev) => (prev === status ? null : status))}
                  className={cn(
                    "rounded-full border px-3 py-1.5 text-xs font-medium touch-manipulation",
                    listStatusFilter === status ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-200 bg-white text-zinc-600"
                  )}
                >
                  {label} ({count})
                </button>
              ))}
              {otherCount > 0 && (
                <button
                  type="button"
                  onClick={() => setListStatusFilter((prev) => (prev === "__other__" ? null : "__other__"))}
                  className={cn(
                    "rounded-full border px-3 py-1.5 text-xs font-medium touch-manipulation",
                    listStatusFilter === "__other__"
                      ? "border-amber-700 bg-amber-700 text-white"
                      : "border-amber-200 bg-amber-50 text-amber-900"
                  )}
                >
                  Other ({otherCount})
                </button>
              )}
            </div>
            {sortedListRequests.length === 0
              ? renderEmpty(requests.length === 0 ? "No vehicle requests yet." : "No requests in this filter.")
              : sortedListRequests.map((req) => {
                  const action = nextActionForRequest(req, nextPerms);
                  return (
                    <div
                      key={req.id}
                      data-testid="vehicle-request-card"
                      className="rounded-lg border border-zinc-200 bg-white text-sm shadow-sm"
                    >
                      <button
                        type="button"
                        onClick={() => setDetailRequest(req)}
                        className="block w-full px-3 py-2 text-left hover:bg-zinc-50 touch-manipulation"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="min-w-0 font-medium text-zinc-900 break-words">{req.purpose || "—"}</span>
                          <Badge
                            variant={(STATUS_COLORS[req.status] || "secondary") as "warning" | "success" | "destructive" | "secondary"}
                            className="shrink-0 text-[11px]"
                          >
                            {req.status}
                          </Badge>
                        </div>
                        <div className="mt-0.5 text-xs text-zinc-600">
                          {req.requested_by_name || "—"} · {req.destination || "—"} · Depart {req.departure_date || "—"}
                          {req.assigned_vehicle_code ? ` · ${req.assigned_vehicle_code}` : ""}
                        </div>
                        <div className="mt-0.5 text-xs text-zinc-500" data-testid="row-status">
                          {t(`requestNext.status.${logisticsStatusKey(req)}`)} · Submitted {formatMissionSubmittedAt(req.created_at) || "—"}
                          {req.mission_title?.trim() || req.mission_destination?.trim()
                            ? ` · Mission: ${req.mission_title?.trim() || req.mission_destination}`
                            : ""}
                        </div>
                      </button>
                      {(action.allowed || action.waitingOnRole) && (
                        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 px-3 py-2" data-testid="next-action-bar">
                          <NextActionControl action={action} t={t} onModal={() => setDetailRequest(req)} />
                        </div>
                      )}
                    </div>
                  );
                })}
          </>
        );
      default:
        return null;
    }
  }

  // Deep links (?mission= from approval notifications, ?highlight= from /fleet-reservations):
  // open the tile that holds the mission, expand its card and scroll to it.
  const deepLinkMissionId = deepLinkMissionIdFromParams(searchParams);
  const deepLinkAppliedRef = useRef(false);
  useEffect(() => {
    if (!deepLinkMissionId || deepLinkAppliedRef.current) return;
    // Wait for the approver queue so a pending mission opens "Pending my approval", not "My requests".
    if (canApproveMission && !pendingLoaded) return;
    const key = tileForMission(deepLinkMissionId, missionGroups);
    if (!key) return;
    deepLinkAppliedRef.current = true;
    setOpenTile(key);
    setExpandedMissionId(deepLinkMissionId);
    setModalFilter("");
    window.setTimeout(() => {
      document
        .getElementById(missionCardDomId(key, deepLinkMissionId))
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
  }, [deepLinkMissionId, missionGroups, canApproveMission, pendingLoaded]);

  return (
    <div className="space-y-4 sm:space-y-6">
      {resubmitReview.dialog}
      {loadError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          <strong className="font-semibold">Could not load vehicle requests.</strong> {loadError}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm text-zinc-500">
            {canApproveMission && pendingMissions.length > 0 && (
              <span className="text-amber-700 font-semibold">
                {pendingMissions.length} mission{pendingMissions.length !== 1 ? "s" : ""} awaiting your approval ·{" "}
              </span>
            )}
            {requests.length} driver request{requests.length !== 1 ? "s" : ""}
            {pendingCount > 0 && <span className="text-amber-600 font-semibold"> ({pendingCount} pending)</span>}
            {pool && <span> · {pool.availableCount} in vehicle pool</span>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <div
            className="flex rounded-lg border border-zinc-200 overflow-hidden"
            data-tutorial="tutorial-vr-pool-toggle"
          >
            <button
              type="button"
              onClick={() => setView("requests")}
              className={`px-4 py-2 text-sm font-medium ${view === "requests" ? "bg-zinc-900 text-white" : "bg-white text-zinc-600 hover:bg-zinc-50"}`}
            >
              Requests
            </button>
            <button
              type="button"
              onClick={() => setView("pool")}
              className={`px-4 py-2 text-sm font-medium border-l border-zinc-200 ${view === "pool" ? "bg-zinc-900 text-white" : "bg-white text-zinc-600 hover:bg-zinc-50"}`}
            >
              Vehicle Pool
            </button>
          </div>
          <span data-tutorial="tutorial-vr-request-btn">
            <Button onClick={() => { setShowForm(!showForm); setEditMissionRequest(null); setView("requests"); }} size="lg" className="touch-manipulation min-h-[48px]">
              + New mission
            </Button>
          </span>
        </div>
      </div>

      {showForm && (
        <RequestForm
          organizationId={organizationId}
          userId={user?.id || ""}
          userName={user?.name || ""}
          onComplete={(message) => {
            setShowForm(false);
            setEditMissionRequest(null);
            setRequestNotice(message || null);
            loadData();
          }}
          onCancel={() => {
            setShowForm(false);
            setEditMissionRequest(null);
          }}
          editMissionRequest={editMissionRequest}
          myOpenRequestCount={missionGroups.my_requests.length}
          onOpenMyRequests={() => openTileModal("my_requests")}
          onMissionsChanged={() => {
            void loadMyMissions();
            void refetchPendingMissions();
          }}
        />
      )}
      {requestNotice && !showForm && (
        <div
          className="flex items-start justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
          role="status"
          data-testid="vr-request-notice"
        >
          <span>{requestNotice}</span>
          <button
            type="button"
            className="text-emerald-800 underline text-xs shrink-0"
            onClick={() => setRequestNotice(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {view === "pool" ? (
        isLoading ? (
          <div className="text-zinc-500 text-center py-12">Loading…</div>
        ) : pool ? (
          <PoolView pool={pool} />
        ) : (
          <div className="text-zinc-500 text-center py-12">
            {loadError
              ? "Vehicle pool could not be loaded. See the message above."
              : "Vehicle pool is unavailable."}
          </div>
        )
      ) : (
        <>
          <section
            aria-label="Requests by status"
            data-testid="request-tiles"
            className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3 lg:grid-cols-4"
          >
            {tileDefs.map((t) => (
              <RequestTile
                key={t.key}
                tileKey={t.key}
                label={t.label}
                hint={t.hint}
                count={t.count}
                pendingCount={t.pending}
                pendingLabel={t.pendingLabel}
                tone={t.tone}
                dataTutorial={t.dataTutorial}
                onOpen={() => openTileModal(t.key)}
              />
            ))}
          </section>
          {isLoading && <p className="text-xs text-zinc-500">Loading requests…</p>}
          <MissionFuelFundingCard
            missions={activeApproved}
            organizationId={organizationId}
            user={user ? { id: user.id, role: user.role } : null}
            onChanged={() => void refetchApprovedMissionsFleet()}
          />
        </>
      )}

      {openTile && openTileDef && (
        <RequestsGroupModal
          tileKey={openTile}
          title={`${openTileDef.label} (${openTileDef.count})`}
          subtitle={openTileDef.subtitle}
          onClose={closeTileModal}
          closeOnEscape={!detailRequest}
        >
          {renderTileBody(openTile)}
        </RequestsGroupModal>
      )}

      {detailRequest && (
        <RequestDetailModal
          request={detailRequest}
          organizationId={organizationId}
          canFullEdit={canFullEdit}
          canApproveMission={canApproveMission}
          canAllocateVehicle={canAllocateVehicle}
          currentUserEmail={user?.email?.trim() ?? ""}
          pool={pool}
          approverName={user?.name || ""}
          onClose={() => setDetailRequest(null)}
          onPatchSaved={(updated) => {
            setDetailRequest(updated);
            void loadData();
            void refetchApprovedMissionsFleet();
          }}
        />
      )}
    </div>
  );
}

function RequestDetailModal({
  request: r,
  organizationId,
  canFullEdit,
  canApproveMission,
  canAllocateVehicle,
  currentUserEmail,
  pool,
  approverName,
  onClose,
  onPatchSaved,
}: {
  request: RequestRow;
  organizationId: string;
  canFullEdit: boolean;
  canApproveMission: boolean;
  canAllocateVehicle: boolean;
  pool: PoolData | null;
  currentUserEmail: string;
  approverName: string;
  onClose: () => void;
  onPatchSaved: (row: RequestRow) => void;
}) {
  const [isActing, setIsActing] = useState(false);
  const [assignVehicleId, setAssignVehicleId] = useState("");
  const [assignOverlapReason, setAssignOverlapReason] = useState("");
  const [reserveOptions, setReserveOptions] = useState<EntityPickerOption[]>([]);
  const [reserveLoading, setReserveLoading] = useState(false);
  useEffect(() => {
    setAssignVehicleId("");
    setAssignOverlapReason("");
  }, [r.id]);

  useEffect(() => {
    if (!r.mission_id || !canAllocateVehicle) {
      setReserveOptions([]);
      return;
    }
    let cancelled = false;
    setReserveLoading(true);
    void (async () => {
      const res = await fetch(`/api/missions/${r.mission_id}/reserve-candidates`, {
        headers: await jsonHeadersWithBearer(),
      });
      const j = (await res.json().catch(() => ({}))) as {
        candidates?: Array<{
          id?: unknown;
          code?: unknown;
          make?: unknown;
          model?: unknown;
          pool?: unknown;
          current_location?: unknown;
          status?: unknown;
        }>;
      };
      if (cancelled) return;
      const rows = Array.isArray(j.candidates) ? j.candidates : [];
      setReserveOptions(
        rows.map((v) => ({
          value: String(v.id ?? ""),
          label: `${String(v.code ?? "")} — ${String(v.make ?? "")} ${String(v.model ?? "")}`,
          description: `Pool: ${v.pool != null ? String(v.pool) : "—"}${v.current_location != null ? ` · ${String(v.current_location)}` : ""}`,
          meta: v.status != null ? String(v.status) : "",
          metaTone: "info" as const,
          searchTokens: [
            String(v.code ?? ""),
            String(v.make ?? ""),
            String(v.model ?? ""),
            String(v.pool ?? ""),
            String(v.current_location ?? ""),
          ],
        }))
      );
      setReserveLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [r.mission_id, r.mission_trip_id, canAllocateVehicle]);

  async function updateStatus(status: string, extra?: Record<string, string>): Promise<void> {
    setIsActing(true);
    const res = await fetch(`/api/vehicle-requests/${r.id}`, {
      method: "PATCH",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify({ status, approvedByName: approverName, ...extra }),
    });
    setIsActing(false);
    if (res.ok) {
      const row = (await res.json()) as RequestRow;
      onPatchSaved(row);
    }
  }

  async function assignVehicle(): Promise<void> {
    if (!assignVehicleId) return;
    setIsActing(true);
    const missionPath = !!r.mission_id;
    const url = missionPath
      ? `/api/missions/${r.mission_id}/reserve-vehicle`
      : `/api/vehicle-requests/${r.id}/assign`;
    const body = missionPath
      ? {
          vehicleId: assignVehicleId,
          ...(assignOverlapReason.trim().length >= 8 ? { overrideReason: assignOverlapReason.trim() } : {}),
        }
      : {
          vehicleId: assignVehicleId,
          approvedByName: approverName,
          ...(assignOverlapReason.trim().length >= 8 ? { overrideReason: assignOverlapReason.trim() } : {}),
        };
    const res = await fetch(url, {
      method: "POST",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify(body),
    });
    setIsActing(false);
    if (res.ok) {
      if (missionPath) {
        const list = await fetch(`/api/vehicle-requests?org=${encodeURIComponent(organizationId)}`, {
          headers: await jsonHeadersWithBearer(),
        });
        if (list.ok) {
          const all = (await list.json()) as RequestRow[];
          const row = Array.isArray(all) ? all.find((x) => x.id === r.id) : undefined;
          if (row) onPatchSaved(row);
          else onPatchSaved(r);
        } else onPatchSaved(r);
      } else {
        const row = (await res.json()) as RequestRow;
        onPatchSaved(row);
      }
      return;
    }
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    window.alert(j.error || "Could not assign or reserve vehicle.");
  }

  const availableVehicles = pool?.pools
    ? Object.values(pool.pools)
        .flat()
        .filter((v) => !v.status || v.status === "operational")
    : [];

  const hasVehicleAssigned = Boolean(r.display_assigned_vehicle_id?.trim() || r.assigned_vehicle_id);
  const poolVehiclePickerOptions = availableVehicles.map<EntityPickerOption>((v) => ({
    value: v.id,
    label: `${v.code} — ${v.make} ${v.model}`,
    description: `Pool: ${v.pool}${v.current_location ? ` · ${v.current_location}` : ""}`,
    meta: v.pool,
    metaTone: "info",
    searchTokens: [v.code, v.make, v.model, v.pool, v.current_location ?? ""],
  }));
  const reservePickerOptions = r.mission_id ? reserveOptions : poolVehiclePickerOptions;


  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vr-detail-title"
    >
      <div
        className="absolute inset-0"
        aria-hidden
        onClick={() => onClose()}
      />
      <Card className="relative z-10 mt-4 w-full max-w-2xl border-zinc-200 shadow-xl">
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2 border-b border-zinc-100 pb-4">
          <div>
            <CardTitle id="vr-detail-title" className="text-lg">
              Request details
            </CardTitle>
            <p className="text-sm text-zinc-500 mt-1">{new Date(r.created_at).toLocaleString()}</p>
          </div>
          <span className="flex flex-wrap items-center gap-2">
            {r.priority === "high" && <Badge variant="destructive">High</Badge>}
            <Badge variant={(STATUS_COLORS[r.status] || "secondary") as "warning" | "success" | "destructive" | "secondary"}>
              {r.status}
            </Badge>
            <Button type="button" variant="outline" size="sm" onClick={() => onClose()}>
              Close
            </Button>
          </span>
        </CardHeader>
        <CardContent className="pt-4 space-y-4">
          {(r.mission_id || r.mission_destination) && (
            <div className="rounded-lg border border-sky-100 bg-sky-50/60 px-3 py-3 space-y-1.5 text-sm">
              <div className="text-xs font-semibold text-sky-900 uppercase tracking-wide">Mission</div>
              {r.mission_title?.trim() && (
                <div>
                  <span className="text-zinc-500 text-xs">Title </span>
                  <span className="text-zinc-900">{r.mission_title}</span>
                </div>
              )}
              <div>
                <span className="text-zinc-500 text-xs">Destination </span>
                <span className="text-zinc-900">{r.mission_destination || r.destination || "—"}</span>
              </div>
              <div className="text-zinc-700 text-xs">
                {r.mission_departure_date || "—"}
                {r.mission_return_date ? ` → ${r.mission_return_date}` : ""}
                {r.mission_status ? ` · plan ${r.mission_status}` : ""}
              </div>
              {r.mission_trip_shape && (
                <div className="text-zinc-700 text-xs">
                  <span className="text-zinc-500">Trip shape: </span>
                  {tripShapeLabel(r.mission_trip_shape)}
                </div>
              )}
              {r.mission_approval_status && (
                <div className="text-zinc-700 text-xs">
                  <span className="text-zinc-500">Mission approval: </span>
                  <strong>{r.mission_approval_status}</strong>
                  <span className="text-zinc-500">
                    {" "}
                    (this is separate from the logistics request status badge above)
                  </span>
                </div>
              )}
              {r.mission_id && (
                <MissionNextOwnerBanner
                  className="mt-2"
                  mission={{
                    id: r.mission_id,
                    approval_status: r.mission_approval_status,
                    trip_id: r.mission_trip_id,
                    assigned_vehicle_id: r.display_assigned_vehicle_id || r.assigned_vehicle_id,
                    assigned_vehicle_code: r.assigned_vehicle_code,
                    created_by_name: r.requested_by_name,
                  }}
                />
              )}
              {r.mission_trip_id && (
                <Link
                  href={`/trips?trip=${encodeURIComponent(r.mission_trip_id)}`}
                  className="inline-block text-sm font-medium text-sky-800 underline underline-offset-2 hover:text-sky-950"
                >
                  Open operational trip
                </Link>
              )}
            </div>
          )}

          <dl className="grid gap-3 sm:grid-cols-2 text-sm">
            <div className="sm:col-span-2">
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Purpose</dt>
              <dd className="text-zinc-900 mt-0.5">{r.purpose || "—"}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Requester</dt>
              <dd className="text-zinc-900 mt-0.5">{r.requested_by_name}</dd>
            </div>
            {(r.designated_operator_label || r.designated_operator_email) && (
              <div>
                <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Designated driver (EHS)</dt>
                <dd className="text-zinc-900 mt-0.5">
                  {r.designated_operator_label || r.designated_operator_email}
                  {r.designated_operator_email && r.designated_operator_label ? (
                    <span className="text-zinc-500 text-xs block">{r.designated_operator_email}</span>
                  ) : null}
                </dd>
              </div>
            )}
            <div>
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Requested for</dt>
              <dd className="text-zinc-900 mt-0.5">{r.requested_for || "—"}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Destination</dt>
              <dd className="text-zinc-900 mt-0.5">{r.destination || "—"}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Departure</dt>
              <dd className="text-zinc-900 mt-0.5">{r.departure_date || "—"}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Return</dt>
              <dd className="text-zinc-900 mt-0.5">{r.return_date || "—"}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Vehicle class</dt>
              <dd className="text-zinc-900 mt-0.5">{r.required_vehicle_class || "Any"}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Passengers</dt>
              <dd className="text-zinc-900 mt-0.5">{r.passengers || "—"}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Loadout / equipment</dt>
              <dd className="text-zinc-900 mt-0.5 whitespace-pre-wrap">{r.loadout_description || "—"}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Notes</dt>
              <dd className="text-zinc-900 mt-0.5 whitespace-pre-wrap">{r.notes || "—"}</dd>
            </div>
          </dl>

          {(r.estimated_route_km != null && r.estimated_route_km > 0) && (
            <div className="text-xs text-zinc-700 rounded-lg border border-zinc-100 bg-zinc-50/80 px-3 py-2 space-y-0.5">
              <div>
                Est. driving distance: <strong>{Math.round(r.estimated_route_km * 10) / 10} km</strong>
                <span className="text-zinc-500"> (one-way, mapped route)</span>
              </div>
              {r.estimated_fuel_liters != null && r.estimated_fuel_liters > 0 && r.fuel_efficiency_l_per_100km != null ? (
                <div>
                  Est. fuel (one-way): <strong>{r.estimated_fuel_liters} L</strong>
                  {" · "}
                  <span className="text-zinc-600">
                    ~{lPer100kmToUsMpg(r.fuel_efficiency_l_per_100km)} US MPG combined (
                    {r.fuel_efficiency_l_per_100km} L/100 km)
                  </span>
                </div>
              ) : (
                <div className="text-amber-800/90">Fuel estimate appears after a vehicle is assigned.</div>
              )}
            </div>
          )}

          {r.assigned_vehicle_code && (
            <div className="text-sm text-emerald-800 font-medium">
              Assigned vehicle: {r.assigned_vehicle_code} — {r.assigned_vehicle_make} {r.assigned_vehicle_model}
            </div>
          )}

          {r.rejection_reason && (
            <div className="text-sm text-red-700 rounded-lg border border-red-100 bg-red-50/80 px-3 py-2">
              {r.rejection_reason}
            </div>
          )}

          {canApproveMission && r.status === "requested" && (
            <div className="flex flex-wrap gap-2 pt-2 border-t border-zinc-100">
              <Button
                size="sm"
                disabled={isActing}
                onClick={() => void updateStatus("approved")}
                className="bg-emerald-600 hover:bg-emerald-700 text-white touch-manipulation"
              >
                Approve mission
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={isActing}
                onClick={() => {
                  const reason = window.prompt("Rejection reason:");
                  if (reason) void updateStatus("rejected", { rejectionReason: reason });
                }}
                className="text-red-600 border-red-200 touch-manipulation"
              >
                Reject
              </Button>
            </div>
          )}

          {canAllocateVehicle && (r.status === "approved" || r.status === "requested") && !hasVehicleAssigned && (
            <div className="flex flex-col gap-2 border-t border-zinc-100 pt-3">
              {r.mission_id && !r.mission_trip_id ? (
                <MissionNextOwnerBanner
                  mission={{
                    id: r.mission_id,
                    approval_status: r.mission_approval_status || "approved",
                    trip_id: null,
                    assigned_vehicle_id: null,
                    created_by_name: r.requested_by_name,
                  }}
                />
              ) : (
                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end">
                  <div className="flex-1 min-w-[200px] space-y-2">
                    <EntityPickerField
                      label={r.mission_id ? "Reserve vehicle (mission)" : "Assign vehicle"}
                      value={assignVehicleId}
                      onChange={setAssignVehicleId}
                      modalTitle={r.mission_id ? "Pick a reservable vehicle" : "Pick an available vehicle"}
                      modalDescription={
                        r.mission_id
                          ? "Candidates match the mission departure date rules and required asset class."
                          : "Operational vehicles in the pool, grouped by make + model."
                      }
                      searchPlaceholder="Search by code, make, model, pool…"
                      placeholder={
                        r.mission_id && reserveLoading ? "Loading candidates…" : "Select vehicle…"
                      }
                      loading={!!r.mission_id && reserveLoading}
                      showCount
                      options={reservePickerOptions}
                      emptyState={
                        <span>
                          {r.mission_id
                            ? "No vehicles match this mission’s dates, status rules, and required class. Adjust the mission or vehicle record, or use a manager overlap override if appropriate."
                            : "No operational vehicles available right now. Check the pool for deployed or maintenance status."}
                        </span>
                      }
                    />
                    {r.mission_id && (
                      <p className="text-[11px] text-zinc-500">
                        Candidates respect mission dates, status rules, and required class. Use the override box below if the vehicle has an overlapping reservation or its registration disc expires before the mission end date.
                      </p>
                    )}
                    <div>
                      <label className="text-xs font-medium text-zinc-600">
                        Override reason (managers / PR approvers, 8+ characters)
                      </label>
                      <textarea
                        value={assignOverlapReason}
                        onChange={(e) => setAssignOverlapReason(e.target.value)}
                        rows={2}
                        placeholder={
                          r.mission_id
                            ? "Overlapping reservation, or mission runs past registration disc expiry on the chosen vehicle"
                            : "Only if the request window extends past the vehicle’s registration disc expiry"
                        }
                        className="mt-0.5 w-full rounded-md border border-zinc-200 px-2 py-1.5 text-sm"
                      />
                    </div>
                  </div>
                  <Button type="button" size="sm" disabled={!assignVehicleId || isActing} onClick={() => void assignVehicle()} className="touch-manipulation">
                    {r.mission_id ? "Reserve" : "Assign"}
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function PoolView({ pool }: { pool: PoolData }) {
  const totalInPools = Object.values(pool.pools).reduce((n, list) => n + list.length, 0);

  return (
    <div className="space-y-6">
      {/* Status summary */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {Object.entries(pool.statusCounts).map(([status, count]) => (
          <Card key={status}>
            <CardContent className="p-3 text-center">
              <div className="text-2xl font-bold">{count}</div>
              <div className="text-xs text-zinc-500 capitalize">{status.replace(/-/g, " ")}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      {totalInPools === 0 && (
        <p className="text-sm text-zinc-600 text-center py-4 rounded-lg border border-zinc-200 bg-zinc-50 px-4">
          No operational or deployed vehicles in this organization’s pool. Other statuses (maintenance, awaiting parts, etc.)
          are excluded here — adjust vehicle status on the vehicle record if needed.
        </p>
      )}

      {/* Pool groups */}
      {Object.entries(pool.pools).map(([poolName, vehicles]) => (
        <Card key={poolName}>
          <CardHeader className="pb-2">
            <CardTitle className="text-base capitalize">{poolName} pool ({vehicles.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {vehicles.map((v) => (
                <div key={v.id} className="flex items-center justify-between gap-2 rounded-lg border border-zinc-100 px-3 py-2">
                  <div className="min-w-0">
                    <span className="font-bold text-sm">{v.code}</span>
                    <span className="text-xs text-zinc-500 ml-2">{v.make} {v.model}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {v.status === "deployed" && (
                      <Badge variant="secondary" className="text-[10px]">Deployed</Badge>
                    )}
                    <Badge variant="success" className="text-[10px]">{v.current_location}</Badge>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ))}

      {/* Pending requests */}
      {pool.pendingRequests.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Pending requests ({pool.pendingRequests.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {pool.pendingRequests.map((r) => (
                <div key={r.id} className="flex items-center justify-between text-sm border-b border-zinc-50 pb-2">
                  <div>
                    <span className="font-medium">{(r as unknown as RequestRow).requested_by_name}</span>
                    <span className="text-zinc-500 ml-2">{r.destination} · {r.departure_date}</span>
                  </div>
                  <Badge variant={(STATUS_COLORS[r.status] || "secondary") as "warning" | "success" | "destructive" | "secondary"}>
                    {r.status}
                  </Badge>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function RequestForm({
  organizationId,
  userId,
  userName,
  onComplete,
  onCancel,
  editMissionRequest,
  myOpenRequestCount = 0,
  onOpenMyRequests,
  onMissionsChanged,
}: {
  organizationId: string;
  userId: string;
  userName: string;
  onComplete: (message?: string) => void;
  onCancel: () => void;
  /** Set by the "My requests" modal's Edit button: load that mission into this form. */
  editMissionRequest?: { id: string; nonce: number } | null;
  myOpenRequestCount?: number;
  onOpenMyRequests?: () => void;
  /** Called after this form reloads the user's missions (save, submit, withdraw…). */
  onMissionsChanged?: () => void;
}) {
  const returnTo = useSearchParams().get("returnTo") || "";
  const [vrSubmitting, setVrSubmitting] = useState(false);
  const [missionSubmitting, setMissionSubmitting] = useState(false);
  const [missionFormError, setMissionFormError] = useState("");
  const [vrFormError, setVrFormError] = useState("");
  const [overrideEnabled, setOverrideEnabled] = useState(false);
  const [overrideReason, setOverrideReason] = useState("");
  // Scenario B: when true, this mission is a public-transport mission
  // (team travels by public transport, no company vehicle). Hides the
  // required-vehicle-class picker and shows a mandatory justification
  // textarea instead.
  const [transportMode, setTransportMode] = useState<"company_vehicle" | "public_transport" | "third_party" | "personal_vehicle">("company_vehicle");
  const publicTransport = transportMode !== "company_vehicle";
  const [publicTransportJustification, setPublicTransportJustification] = useState("");
  const [assetsBeingMoved, setAssetsBeingMoved] = useState(false);
  const [fuelDisposition, setFuelDisposition] = useState<FuelDisposition>("");
  const [fuelSubmitFields, setFuelSubmitFields] = useState<Record<string, unknown>>({});
  const [missionVehicleClass, setMissionVehicleClass] = useState("");
  const [personnelManifest, setPersonnelManifest] = useState<ManifestPassenger[]>([]);
  const { canOverride, canOverrideDriver } = useOverrideCapability(organizationId);
  const managerOverrideReady =
    canOverride && overrideEnabled && overrideReason.trim().length >= 8;
  // Driver-approval override (hotfix 2026-10-09): also manager / fleet lead / HR allocator.
  const showOverridePanel = canOverride || canOverrideDriver;
  const driverOverrideReady =
    showOverridePanel && overrideEnabled && overrideReason.trim().length >= 8;
  const [driverOverrideName, setDriverOverrideName] = useState("");
  const [missionMessage, setMissionMessage] = useState<string | null>(null);
  const [sites, setSites] = useState<RefRow[]>([]);
  const [departments, setDepartments] = useState<RefRow[]>([]);
  const [myMissions, setMyMissions] = useState<PlannedMissionRow[]>([]);
  const [approvedMissions, setApprovedMissions] = useState<PlannedMissionRow[]>([]);
  const [editingMissionDraftId, setEditingMissionDraftId] = useState<string | null>(null);
  const [editingMissionApproval, setEditingMissionApproval] = useState("draft");
  const editingSubmittedMission = editingMissionDraftId !== null && editingMissionApproval !== "draft";
  const [missionsLoading, setMissionsLoading] = useState(false);
  const [selectedMissionId, setSelectedMissionId] = useState("");
  const [openRequests, setOpenRequests] = useState<OpenMissionRequestRow[]>([]);
  const [openResolution, setOpenResolution] = useState<"" | "resume" | "supersede" | "separate">("");
  const [resumingRequestId, setResumingRequestId] = useState<string | null>(null);
  const [replacingRequestId, setReplacingRequestId] = useState<string | null>(null);
  const [separateReason, setSeparateReason] = useState("");
  const vrFormRef = useRef<HTMLFormElement | null>(null);
  const emptyRoutePlan = (): MissionRouteValue => ({
    roundTrip: false,
    origin: { siteCode: "HQ", label: "Head office", lat: null, lng: null },
    destination: { siteCode: "", label: "", lat: null, lng: null },
    waypoints: [],
  });
  const [routePlan, setRoutePlan] = useState<MissionRouteValue>(emptyRoutePlan);
  const [requestedForChoice, setRequestedForChoice] = useState("");
  const [requestedForOther, setRequestedForOther] = useState("");
  const [designatedOperator, setDesignatedOperator] = useState<DesignatedOperatorSelection | null>(null);
  const [eligibility, setEligibility] = useState<{
    canRequestVehicle: boolean;
    isApprovedDriver: boolean;
    fmAppQuizPassed: boolean;
    fmQuizPath: string;
  } | null>(null);
  const missionFormRef = useRef<HTMLFormElement | null>(null);
  const onMissionsChangedRef = useRef(onMissionsChanged);
  useEffect(() => {
    onMissionsChangedRef.current = onMissionsChanged;
  }, [onMissionsChanged]);
  const loadedMissionsOnceRef = useRef(false);

  const loadApprovedMissions = useCallback(() => {
    setMissionsLoading(true);
    void (async () => {
      const headers = await jsonHeadersWithBearer();
      try {
        const res = await fetch(
          `/api/missions?org=${encodeURIComponent(organizationId)}&status=planned&approvalStatus=all&createdByMe=true`,
          { headers }
        );
        const raw = res.ok ? ((await res.json()) as PlannedMissionRow[]) : [];
        const rows = Array.isArray(raw) ? raw : [];
        setMyMissions(sortMissionsNewestFirst(rows));
        setApprovedMissions(
          rows.filter((m) => String(m.approval_status || "").toLowerCase() === "approved")
        );
        // The page keeps its own copy for the tiles; refresh it after changes made here.
        if (loadedMissionsOnceRef.current) onMissionsChangedRef.current?.();
        loadedMissionsOnceRef.current = true;
      } catch {
        setMyMissions([]);
        setApprovedMissions([]);
      } finally {
        setMissionsLoading(false);
      }
    })();
  }, [organizationId]);

  const draftMissions = myMissions.filter((m) => String(m.approval_status || "").toLowerCase() === "draft");

  useEffect(() => {
    Promise.all([
      fetch(`/api/reference-data?org=${organizationId}&type=site`).then((r) => r.json()),
      fetch(`/api/reference-data?org=${organizationId}&type=department`).then((r) => r.json()),
    ])
      .then(([s, d]) => {
        setSites(((s || []) as RefRow[]).filter((row) => row.active));
        setDepartments(((d || []) as RefRow[]).filter((row) => row.active));
      })
      .catch(() => {
        setSites([]);
        setDepartments([]);
      });
  }, [organizationId]);

  useEffect(() => {
    loadApprovedMissions();
  }, [loadApprovedMissions]);

  useEffect(() => {
    setDesignatedOperator(null);
  }, [organizationId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const headers = await jsonHeadersWithBearer();
        const res = await fetch(
          `/api/me/vehicle-request-eligibility?org=${encodeURIComponent(organizationId)}`,
          { headers }
        );
        if (!res.ok || cancelled) return;
        const j = (await res.json()) as {
          canRequestVehicle?: boolean;
          isApprovedDriver?: boolean;
          fmAppQuizPassed?: boolean;
          fmQuizPath?: string;
        };
        if (cancelled) return;
        setEligibility({
          canRequestVehicle: !!j.canRequestVehicle,
          isApprovedDriver: !!j.isApprovedDriver,
          fmAppQuizPassed: !!j.fmAppQuizPassed,
          fmQuizPath: j.fmQuizPath || "/fm-quiz",
        });
      } catch {
        if (!cancelled) setEligibility(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [organizationId]);

  function selectMissionForRequest(missionId: string): void {
    setSelectedMissionId(missionId);
    setOpenRequests([]);
    setOpenResolution("");
    setResumingRequestId(null);
    setReplacingRequestId(null);
    setSeparateReason("");
  }

  useEffect(() => {
    if (!selectedMissionId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(
          `/api/vehicle-requests?org=${encodeURIComponent(organizationId)}&openForMission=${encodeURIComponent(selectedMissionId)}`,
          { headers: await jsonHeadersWithBearer() }
        );
        if (!res.ok || cancelled) return;
        const j = (await res.json()) as { requests?: OpenMissionRequestRow[] };
        if (!cancelled) setOpenRequests(Array.isArray(j.requests) ? j.requests : []);
      } catch {
        if (!cancelled) setOpenRequests([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedMissionId, organizationId]);

  const replaceableRequests = openRequests.filter((r) => !r.allocated && r.requestedById === userId);

  async function resumeOpenRequest(requestId: string): Promise<void> {
    setVrFormError("");
    const res = await fetch(`/api/vehicle-requests/${encodeURIComponent(requestId)}`, {
      headers: await jsonHeadersWithBearer(),
    });
    if (!res.ok) {
      setVrFormError("Could not load that request. Try again, or choose another option.");
      return;
    }
    const r = (await res.json()) as Record<string, string | null>;
    const form = vrFormRef.current;
    const setField = (name: string, value: string | null | undefined) => {
      const el = form?.elements.namedItem(name);
      if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
        el.value = String(value ?? "");
      }
    };
    setField("purpose", r.purpose);
    setField("passengers", r.passengers);
    setField("loadoutDescription", r.loadout_description);
    setField("priority", r.priority || "normal");
    setField("notes", r.notes);
    const requestedFor = String(r.requested_for || "").trim();
    const dept = departments.find((d) => d.label === requestedFor || d.code === requestedFor);
    if (!requestedFor) {
      setRequestedForChoice("");
    } else if (dept) {
      setRequestedForChoice(dept.code);
    } else {
      setRequestedForChoice("__other__");
      setRequestedForOther(requestedFor);
    }
    if (r.designated_operator_id) {
      setDesignatedOperator({
        id: String(r.designated_operator_id),
        displayName: String(r.designated_operator_label || r.designated_operator_email || ""),
        email: String(r.designated_operator_email || ""),
      });
    }
    setResumingRequestId(requestId);
    setOpenResolution("resume");
  }

  const siteRows = sites.filter((s) => s.code !== "OTHER");
  const selectedMission = approvedMissions.find((m) => m.id === selectedMissionId);

  function loadMissionDraftIntoForm(m: PlannedMissionRow): void {
    setEditingMissionDraftId(m.id);
    setEditingMissionApproval(String(m.approval_status || "draft").toLowerCase());
    const mode = m.transport_mode;
    setTransportMode(mode === "public_transport" || mode === "third_party" || mode === "personal_vehicle" ? mode : "company_vehicle");
    setPublicTransportJustification(String(m.public_transport_justification || ""));
    setAssetsBeingMoved(Boolean(m.assets_being_moved));
    const shape = normalizeTripShape(m.trip_shape);
    const orderedStops = [...(m.stops || [])].sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
    const originCode = String(m.departure_location || "HQ").trim() || "HQ";
    const originSite = siteRows.find((s) => s.code === originCode);
    let stopRows = orderedStops;
    if (shape === "round_trip" && orderedStops.length > 0) {
      const last = orderedStops[orderedStops.length - 1];
      if (String(last.location || "").trim().toUpperCase() === originCode.toUpperCase() || /return leg/i.test(String(last.notes || ""))) {
        stopRows = orderedStops.slice(0, -1);
      }
    }
    const destCode = String(m.destination || "").trim();
    const destIsStop = stopRows.some((s) => String(s.location || "").trim().toLowerCase() === destCode.toLowerCase());
    const interior = (destIsStop ? stopRows.filter((s) => String(s.location || "").trim().toLowerCase() !== destCode.toLowerCase()) : stopRows);
    const destSite = siteRows.find((s) => s.code === destCode);
    setRoutePlan({
      roundTrip: shape === "round_trip",
      origin: {
        siteCode: originSite ? originCode : "",
        label: originSite?.label || originCode,
        lat: null,
        lng: null,
      },
      destination: {
        siteCode: destSite ? destCode : "",
        label: destSite?.label || destCode,
        lat: null,
        lng: null,
      },
      waypoints: interior.map((s) => ({
        siteCode: siteRows.some((row) => row.code === s.location) ? String(s.location || "") : "",
        label: String(s.location || ""),
        lat: s.lat ?? null,
        lng: s.lng ?? null,
        loadOut: String(s.load_out || ""),
        loadIn: String(s.load_in || ""),
        notes: String(s.notes || ""),
      })),
    });
    const form = missionFormRef.current;
    if (!form) return;
    const setValue = (name: string, value: string): void => {
      const el = form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | null;
      if (el) el.value = value;
    };
    setValue("cmTitle", String(m.title || ""));
    setValue("cmDepartureDate", String(m.departure_date || ""));
    setValue("cmReturnDate", String(m.return_date || ""));
    setPersonnelManifest(parsePersonnelManifest(m.personnel_manifest));
    setValue("cmLoadout", String(m.loadout_summary || ""));
    setValue("cmNotes", String(m.notes || ""));
    setValue("cmMissionProfile", String(m.mission_profile || "local"));
    setValue("cmRequiredVehicleClass", String(m.required_vehicle_class || ""));
    setMissionVehicleClass(String(m.required_vehicle_class || ""));
  }

  // Load a mission chosen from the "My requests" modal (Edit) into the form.
  const handledEditNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!editMissionRequest || handledEditNonceRef.current === editMissionRequest.nonce) return;
    const m = myMissions.find((row) => row.id === editMissionRequest.id);
    if (!m || !missionFormRef.current) return;
    handledEditNonceRef.current = editMissionRequest.nonce;
    loadMissionDraftIntoForm(m);
    missionFormRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    // loadMissionDraftIntoForm is recreated each render; the nonce guard keeps this one-shot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMissionRequest, myMissions, sites]);

  const missionReview = useMissionSubmissionReview(async (id) => {
    const full = await fetch(`/api/missions/${encodeURIComponent(id)}`, { headers: await jsonHeadersWithBearer() });
    if (!full.ok) {
      setMissionFormError("The earlier request could not be opened. Check My requests and try again.");
      return;
    }
    loadMissionDraftIntoForm((await full.json()) as PlannedMissionRow);
    setMissionFormError("");
    setMissionMessage("Editing the earlier mission. This new request was not submitted.");
  });

  async function submitDraftMissionNow(missionId: string): Promise<void> {
    const headers = await jsonHeadersWithBearer();
    const res = await missionReview.submit((duplicateReview) => fetch(`/api/missions/${missionId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ action: "submit", duplicateReview }),
    }));
    if (!res) return;
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setMissionFormError(err.error || "Could not submit mission draft.");
      return;
    }
    setMissionMessage("Mission submitted for management approval.");
    setEditingMissionDraftId(null);
    loadApprovedMissions();
  }

  async function handleCreateMission(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setMissionMessage(null);
    setMissionFormError("");
    // Capture before any await — React nulls event.currentTarget after the handler yields.
    const form = e.currentTarget;
    const fd = new FormData(form);
    const button = (e.nativeEvent as SubmitEvent).submitter;
    const intent = (button instanceof HTMLButtonElement ? button.value : "submit").toLowerCase();
    const saveAsDraft = intent === "savedraft";
    const destination = (routePlan.destination.siteCode || routePlan.destination.label).trim();
    if (!destination) {
      setMissionFormError("Choose a destination for the mission.");
      return;
    }
    const originLabel = (routePlan.origin.siteCode || routePlan.origin.label || "HQ").trim() || "HQ";
    const tripShape: "one_way" | "round_trip" | "multi_stop" = routePlan.roundTrip
      ? "round_trip"
      : routePlan.waypoints.some((w) => (w.siteCode || w.label).trim() || w.lat != null)
        ? "multi_stop"
        : "one_way";
    const departureDate = String(fd.get("cmDepartureDate") || "").trim();
    if (!departureDate) {
      setMissionFormError("Departure date is required for the mission.");
      return;
    }
    if (publicTransport && publicTransportJustification.trim().length < 20) {
      setMissionFormError(
        "Public-transport missions require a justification of at least 20 characters (e.g. 'no vehicles available for this date range').",
      );
      return;
    }
    const reqClass = publicTransport
      ? ""
      : String(fd.get("cmRequiredVehicleClass") || "").trim();
    if (!publicTransport && !reqClass) {
      setMissionFormError("Select the vehicle type / asset class required for this mission.");
      return;
    }
    if (personnelManifest.length < 1) {
      setMissionFormError("Select at least one person from the HR directory for this mission.");
      return;
    }
    const crewParsed = personnelManifest.length;
    const waypointStops = routePlan.waypoints
      .map((s) => ({
        location: (s.siteCode || s.label).trim(),
        loadOut: s.loadOut.trim(),
        loadIn: s.loadIn.trim(),
        notes: s.notes.trim(),
        lat: s.lat,
        lng: s.lng,
      }))
      .filter((s) => s.location || s.lat != null);
    const finalStops = buildStoredMissionStops({
      tripShape,
      originLabel,
      destination,
      waypoints: waypointStops.map((s) => ({
        ...s,
        lat: s.lat ?? null,
        lng: s.lng ?? null,
      })),
      destinationLat: routePlan.destination.lat,
      destinationLng: routePlan.destination.lng,
      originLat: routePlan.origin.lat,
      originLng: routePlan.origin.lng,
    });
    // Same rule the server applies, so a stop that is the destination itself is caught here with a clear message.
    const routeProblem = validateRoutePlan({ tripShape, destination, stops: normalizeRouteStops(finalStops) });
    if (routeProblem) {
      setMissionFormError(routeProblem);
      return;
    }
    setMissionSubmitting(true);
    try {
      const payload = {
        organizationId,
        title: String(fd.get("cmTitle") || "").slice(0, 240),
        destination,
        departureLocation: originLabel,
        departureLat: routePlan.origin.lat,
        departureLng: routePlan.origin.lng,
        destinationLat: routePlan.destination.lat,
        destinationLng: routePlan.destination.lng,
        departureDate,
        returnDate: String(fd.get("cmReturnDate") || ""),
        passengers: manifestDisplayNames(personnelManifest),
        crewSize: crewParsed,
        personnelManifest,
        loadoutSummary: String(fd.get("cmLoadout") || ""),
        missionType: "other",
        notes: String(fd.get("cmNotes") || ""),
        missionProfile: String(fd.get("cmMissionProfile") || "local"),
        tripShape,
        stops: finalStops,
        requiredVehicleClass: reqClass,
        transportMode,
        publicTransportJustification: publicTransport
          ? publicTransportJustification.trim()
          : "",
        assetsBeingMoved,
        ...(!publicTransport ? fuelSubmitFields : {}),
      };
      const headers = await jsonHeadersWithBearer();
      let res: Response | null;
      const editingApproval = editingMissionApproval;

      async function postNewMission(duplicateReview?: MissionReviewChoice): Promise<Response> {
        return fetch("/api/missions", {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...payload,
            action: saveAsDraft ? "saveDraft" : "submit",
            duplicateReview,
          }),
        });
      }

      if (editingMissionDraftId) {
        res = await fetch(`/api/missions/${editingMissionDraftId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify(payload),
        });
        if (res.ok && editingApproval === "draft" && !saveAsDraft) {
          res = await missionReview.submit((duplicateReview) => fetch(`/api/missions/${editingMissionDraftId}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ action: "submit", duplicateReview }),
          }));
        }
      } else {
        res = saveAsDraft ? await postNewMission() : await missionReview.submit(postNewMission);
      }
      if (!res) return;
      if (res.ok) {
        const savedPending =
          editingApproval === "pending" || editingApproval === "revision_requested";
        setMissionMessage(
          saveAsDraft
            ? "Mission draft saved. Only you and admins can edit it until submission; IS&T may view it for diagnosis."
            : savedPending
              ? "Mission updated. Approvers were notified if you changed dates, route, or other plan details."
              : "Mission submitted for management approval (profile and vehicle class are stored on the mission). After approval, approved drivers may submit a logistics request below so the row appears in the pool queue; fleet reserves a specific vehicle on the mission."
        );
        form.reset();
        setMissionVehicleClass("");
        setFuelSubmitFields({});
        setPersonnelManifest([]);
        setRoutePlan(emptyRoutePlan());
        setEditingMissionDraftId(null);
        loadApprovedMissions();
      } else {
        const err = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          missions?: PlannedMissionRow[];
        };
        if (err.code === "similar_mission_exists" && editingMissionDraftId) {
          setMissionFormError(err.error || "Another active mission matches these dates and destination.");
        } else {
          setMissionFormError(err.error || "Could not create mission.");
        }
      }
    } finally {
      setMissionSubmitting(false);
    }
  }

  async function handleVehicleRequest(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setVrFormError("");
    const overrideReady = managerOverrideReady;
    if (overrideEnabled && overrideReason.trim().length > 0 && overrideReason.trim().length < 8) {
      setVrFormError(`Override reason must be at least 8 characters (${overrideReason.trim().length} typed).`);
      return;
    }
    if (!designatedOperator?.id && !overrideReady && !driverOverrideReady) {
      setVrFormError(
        showOverridePanel
          ? "Select the approved driver from the list, or tick the override below, give a reason (8+ characters) and type the driver's name."
          : "Select the approved driver for this request from the list (EHS register for the organisation shown in the dialog). If you are eligible but not listed, ask EHS to complete your file."
      );
      return;
    }
    if (!designatedOperator?.id && driverOverrideReady && !overrideReady && !driverOverrideName.trim()) {
      setVrFormError("Driver override: type the driver's name (staff member not yet on the approved-driver register).");
      return;
    }
    if (!selectedMissionId && !overrideReady) {
      setVrFormError("Select an approved mission.");
      return;
    }
    const fd = new FormData(e.currentTarget);
    const missionClass = selectedMission?.required_vehicle_class?.trim() ?? "";
    const vehicleClass =
      missionClass || String(fd.get("requiredVehicleClass") || "").trim();
    if (!vehicleClass && !overrideReady) {
      setVrFormError(
        "Select a mission that has a required vehicle class, or choose the vehicle type below (legacy missions without a class)."
      );
      return;
    }
    let requestedFor = "";
    if (requestedForChoice === "__other__") {
      requestedFor = requestedForOther.trim();
      if (!requestedFor) {
        setVrFormError("Enter a team or person, or pick a different option.");
        return;
      }
    } else if (requestedForChoice) {
      const dept = departments.find((d) => d.code === requestedForChoice);
      requestedFor = dept ? dept.label : requestedForChoice;
    }
    if (openRequests.length > 0 && !openResolution) {
      setVrFormError("This mission already has a vehicle request. Choose one of the options above before submitting.");
      return;
    }
    if (openResolution === "separate" && separateReason.trim().length < 8) {
      setVrFormError("Say why this is a separate request (at least 8 characters).");
      return;
    }
    if (openResolution === "resume" && resumingRequestId) {
      setVrSubmitting(true);
      const patch: Record<string, unknown> = {
        purpose: fd.get("purpose") || "",
        passengers: fd.get("passengers") || "",
        loadoutDescription: fd.get("loadoutDescription") || "",
        priority: fd.get("priority") || "normal",
        notes: fd.get("notes") || "",
        requestedFor,
      };
      if (vehicleClass) patch.requiredVehicleClass = vehicleClass;
      if (designatedOperator?.id) patch.designatedOperatorId = designatedOperator.id;
      if (driverOverrideReady) patch.overrideReason = overrideReason.trim();
      const res = await fetch(`/api/vehicle-requests/${encodeURIComponent(resumingRequestId)}`, {
        method: "PATCH",
        headers: await jsonHeadersWithBearer(),
        body: JSON.stringify(patch),
      });
      setVrSubmitting(false);
      if (res.ok) {
        onComplete("Vehicle request updated. Fleet allocates the vehicle on that request.");
      } else {
        const err = await res.json().catch(() => ({}));
        setVrFormError((err as { error?: string }).error || "Could not save your changes.");
      }
      return;
    }
    setVrSubmitting(true);
    const payload: Record<string, unknown> = {
      organizationId,
      missionId: selectedMissionId,
      requestedById: userId,
      requestedByName: userName,
      requestedFor,
      purpose: fd.get("purpose") || "",
      passengers: fd.get("passengers") || "",
      requiredVehicleClass: vehicleClass,
      loadoutDescription: fd.get("loadoutDescription") || "",
      priority: fd.get("priority") || "normal",
      notes: fd.get("notes") || "",
    };
    if (overrideReady || driverOverrideReady) {
      payload.overrideReason = overrideReason.trim();
    }
    if (driverOverrideReady && !designatedOperator?.id && driverOverrideName.trim()) {
      payload.driverOverrideName = driverOverrideName.trim();
    }
    if (designatedOperator?.id) {
      payload.designatedOperatorId = designatedOperator.id;
    }
    if (openResolution === "supersede" || openResolution === "separate") {
      payload.openRequestResolution = openResolution;
      if (openResolution === "supersede") {
        payload.replaceRequestId = replacingRequestId;
        payload.replaceRequestUpdatedAt = openRequests.find((row) => row.id === replacingRequestId)?.updatedAt;
      }
    }
    if (openResolution === "separate") {
      payload.separateReason = separateReason.trim();
    }
    const res = await fetch("/api/vehicle-requests", {
      method: "POST",
      headers: await jsonHeadersWithBearer(),
      body: JSON.stringify(payload),
    });
    setVrSubmitting(false);
    if (res.ok) {
      onComplete(
        openResolution === "supersede"
          ? "Vehicle request submitted and the earlier one cancelled. Fleet allocates the vehicle on the new request."
          : "Vehicle request submitted. Fleet allocates the vehicle on that request."
      );
      return;
    }
    const err = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      requests?: OpenMissionRequestRow[];
    };
    if (res.status === 409 && Array.isArray(err.requests)) {
      setOpenRequests(err.requests);
      setOpenResolution("");
      setReplacingRequestId(null);
    }
    setVrFormError(err.error || "Failed to submit request.");
  }

  return (
    <div className="space-y-6" data-tutorial="tutorial-vr-form">
      {missionReview.dialog}
      {returnTo && (
        <div className="text-sm">
          <Link
            href={returnTo}
            className="text-blue-600 hover:underline"
          >
            ← Back to {returnTo}
          </Link>
        </div>
      )}
      <Card className="border-sky-200 bg-sky-50/30">
        <CardHeader>
          <CardTitle className="text-base">1. Create a mission (any signed-in user)</CardTitle>
          <p className="text-sm text-zinc-600 font-normal">
            Set the route on the map (origin, destination, round trip or stops), then the dates, vehicle class, and loadout. Management approves the mission; fleet allocates a vehicle after the trip exists.
          </p>
        </CardHeader>
        <CardContent>
          <form ref={missionFormRef} onSubmit={(e) => void handleCreateMission(e)} className="space-y-4">
            <Input name="cmTitle" label="Mission title" placeholder="Short label (optional)" />
            <div data-tutorial="tutorial-vr-route-estimate">
              <MissionRouteEditor
                organizationId={organizationId}
                sites={siteRows.map((s) => ({ code: s.code, label: s.label, meta: s.meta }))}
                value={routePlan}
                onChange={setRoutePlan}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Input name="cmDepartureDate" label="Departure date *" type="date" required />
              <Input name="cmReturnDate" label="Return date" type="date" />
            </div>
            <PassengerManifestPicker
              value={personnelManifest}
              onChange={setPersonnelManifest}
              required
              showTravelMode={false}
              label="People on this mission"
              helperText="Search and select everyone travelling on this mission from the HR directory. Free-text names are not accepted. Crew size is the number selected."
              emptyHint="Select at least one person from the HR directory."
              modalTitle="Select people from HR directory"
              addButtonLabel={
                personnelManifest.length > 0
                  ? `Edit people (${personnelManifest.length})`
                  : "Add people from HR directory"
              }
            />
            {personnelManifest.length > 0 && (
              <p className="text-xs text-zinc-600">
                Crew size: <span className="font-medium text-zinc-900">{personnelManifest.length}</span>
              </p>
            )}
            <Input name="cmLoadout" label="Loadout / equipment" placeholder="Cargo summary for the mission" />
            <label className="flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-sm">
              <input
                type="checkbox"
                checked={assetsBeingMoved}
                onChange={(e) => setAssetsBeingMoved(e.target.checked)}
                className="mt-0.5 h-4 w-4"
              />
              <span className="text-zinc-700">
                <span className="font-medium">Assets / equipment being moved</span>
                <span className="block text-xs text-zinc-500 mt-0.5">
                  When checked, the mission requires at least one AM loadout manifest to be linked
                  before trip checkout. Create the manifest in AM, then paste its document id on the
                  mission card after submission.
                </span>
              </span>
            </label>
            <div className="flex flex-col gap-1.5">
              <label className="text-sm font-medium text-zinc-700">Transport mode *</label>
              <select
                value={transportMode}
                onChange={(e) => setTransportMode(e.target.value as typeof transportMode)}
                className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm"
              >
                <option value="company_vehicle">Company vehicle (default)</option>
                <option value="public_transport">Public transport (taxi / bus)</option>
                <option value="third_party">Third-party / hired transport</option>
                <option value="personal_vehicle">Personal vehicle (reimbursement separate)</option>
              </select>
              <p className="text-[11px] text-zinc-500">
                Non-company modes require management approval and a written justification. Vehicle
                allocation, DVC and trip-readiness gates are skipped; the trip is still lodged for
                HR/deployment tracking.
              </p>
            </div>
            {publicTransport && (
              <div className="flex flex-col gap-1.5">
                <label className="text-sm font-medium text-zinc-700">
                  {transportMode === "personal_vehicle" ? "Personal-vehicle justification *" : transportMode === "third_party" ? "Third-party transport justification *" : "Public-transport justification *"}
                </label>
                <textarea
                  value={publicTransportJustification}
                  onChange={(e) => setPublicTransportJustification(e.target.value)}
                  placeholder={
                    transportMode === "personal_vehicle"
                      ? "e.g. No fleet vehicles available for this date; using personal vehicle, reimbursement claim to follow."
                      : transportMode === "third_party"
                        ? "e.g. No fleet vehicles available; hired transport arranged with vendor X for the route."
                        : "e.g. No 4WD vehicles available for the Maseru–Mokhotlong route on this date; team to deploy via shared taxi."
                  }
                  rows={3}
                  maxLength={1000}
                  className="w-full rounded-lg border border-amber-300 bg-white px-3 py-2 text-sm"
                />
                <p className="text-xs text-zinc-500">
                  Minimum 20 characters. This is audited and visible to approvers.
                </p>
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div className="flex flex-col gap-1.5">
                <label className="text-sm font-medium text-zinc-700">Mission profile *</label>
                <select
                  name="cmMissionProfile"
                  required
                  defaultValue="local"
                  className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm"
                >
                  {MISSION_PROFILE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-zinc-500">Local affects pre-trip readiness rules vs field deployments.</p>
              </div>
              <div className={`flex flex-col gap-1.5 ${publicTransport ? "opacity-50" : ""}`}>
                <label className="text-sm font-medium text-zinc-700">
                  Vehicle type needed {publicTransport ? "" : "*"}
                </label>
                <select
                  name="cmRequiredVehicleClass"
                  onChange={(e) => setMissionVehicleClass(e.target.value)}
                  disabled={publicTransport}
                  required={!publicTransport}
                  className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm disabled:bg-zinc-100"
                >
                  <option value="" disabled>
                    {publicTransport ? "Not required (public transport)" : "Select type…"}
                  </option>
                  {(Object.values(ASSET_CLASS) as AssetClass[]).map((c) => (
                    <option key={c} value={c}>
                      {ASSET_CLASS_LABELS[c]}
                    </option>
                  ))}
                </select>
                {publicTransport && (
                  <p className="text-xs text-zinc-500">
                    Skipped — no company vehicle on this mission.
                  </p>
                )}
              </div>
            </div>
            <Input name="cmNotes" label="Mission notes" placeholder="Optional" />
            {missionMessage && (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                {missionMessage}
              </div>
            )}
            {editingMissionDraftId && (
              <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900" data-testid="editing-mission-banner">
                Editing an existing request ({myMissions.find((m) => m.id === editingMissionDraftId)?.ref || editingMissionDraftId.slice(0, 8)}). Submitting updates it instead of filing a new one.
              </div>
            )}
            {onOpenMyRequests && myOpenRequestCount > 0 && (
              <button
                type="button"
                onClick={onOpenMyRequests}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50/80 px-3 py-2 text-left text-xs text-zinc-700 hover:bg-zinc-100"
                data-testid="open-my-requests-from-form"
              >
                You already have {myOpenRequestCount} open mission request{myOpenRequestCount === 1 ? "" : "s"}. Check{" "}
                <span className="font-medium underline">My requests</span> before filing another.
              </button>
            )}
            {draftMissions.length > 0 && (
              <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-3 space-y-2">
                <div className="text-sm font-medium text-blue-900">Mission drafts</div>
                <p className="text-xs text-blue-800">
                  Drafts are private to creator + admin + IT and auto-expire after 30 days if not submitted.
                </p>
                <div className="space-y-2">
                  {draftMissions.map((m) => (
                    <div key={m.id} className="rounded-md border border-blue-200 bg-white px-3 py-2 text-sm flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-medium text-zinc-900 truncate">
                          {(m.title?.trim() || m.destination).slice(0, 120)}
                        </div>
                        <div className="text-xs text-zinc-600">
                          {m.destination || "—"} · {m.departure_date || "—"}
                          {m.updated_at ? ` · Updated ${new Date(m.updated_at).toLocaleString()}` : ""}
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <Button type="button" size="sm" variant="outline" onClick={() => loadMissionDraftIntoForm(m)}>
                          {editingMissionDraftId === m.id ? "Editing" : "Edit draft"}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          className="bg-blue-700 hover:bg-blue-800"
                          onClick={() => void submitDraftMissionNow(m.id)}
                        >
                          Submit
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {!publicTransport && (
              <FuelBudgetPanel
                organizationId={organizationId}
                tripShape={
                  routePlan.roundTrip
                    ? "round_trip"
                    : routePlan.waypoints.some((w) => (w.siteCode || w.label).trim())
                      ? "multi_stop"
                      : "one_way"
                }
                vehicleClass={missionVehicleClass}
                routeLocked
                stops={(() => {
                  const originLabel = (routePlan.origin.siteCode || routePlan.origin.label || "HQ").trim() || "HQ";
                  const destLabel = (routePlan.destination.siteCode || routePlan.destination.label).trim();
                  const pts: FuelStopDraft[] = [
                    { label: originLabel, siteCode: originLabel, lat: routePlan.origin.lat, lng: routePlan.origin.lng },
                  ];
                  for (const s of routePlan.waypoints) {
                    const label = (s.siteCode || s.label).trim();
                    if (!label && s.lat == null) continue;
                    pts.push({ label, siteCode: s.siteCode || label, lat: s.lat, lng: s.lng });
                  }
                  if (destLabel && !pts.slice(1).some((p) => p.label.toLowerCase() === destLabel.toLowerCase())) {
                    pts.push({
                      label: destLabel,
                      siteCode: routePlan.destination.siteCode || destLabel,
                      lat: routePlan.destination.lat,
                      lng: routePlan.destination.lng,
                    });
                  }
                  return pts.length >= 2 ? pts : [...pts, { label: "", siteCode: "", lat: null, lng: null }];
                })()}
                disposition={fuelDisposition}
                onDispositionChange={setFuelDisposition}
                onSnapshotChange={(_snap, fields) => setFuelSubmitFields(fields)}
              />
            )}
            {missionFormError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{missionFormError}</div>
            )}
            <div className="flex flex-wrap gap-2">
              {!editingSubmittedMission && <Button
                type="submit"
                name="intent"
                value="saveDraft"
                variant="outline"
                disabled={missionSubmitting}
                size="lg"
                className="touch-manipulation"
              >
                {missionSubmitting ? "Saving…" : editingMissionDraftId ? "Update draft" : "Save draft"}
              </Button>}
              <Button
                type="submit"
                name="intent"
                value="submit"
                disabled={missionSubmitting}
                size="lg"
                className="touch-manipulation"
              >
                {missionSubmitting ? "Saving…" : editingSubmittedMission ? "Save changes to this mission" : editingMissionDraftId ? "Submit draft for approval" : "Submit mission for approval"}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card className="border-emerald-200">
        <CardHeader>
          <CardTitle className="text-base">2. Driver logistics request (EHS approved drivers)</CardTitle>
          <p className="text-sm text-zinc-600 font-normal">
            Links an approved mission to a pool queue row (purpose, priority, notes). Required vehicle class is taken from the mission when set; fleet reserves a specific vehicle on the mission after line approval.
            Designated drivers must be EHS-compliant <strong>and</strong> have passed the{" "}
            <Link href="/fm-quiz" className="text-blue-700 underline">
              FM app quiz
            </Link>
            .
          </p>
        </CardHeader>
        <CardContent>
          {eligibility && !eligibility.fmAppQuizPassed && (
            <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
              You have not passed the FM app quiz yet. Drivers must pass it before they can be designated.{" "}
              <Link href={eligibility.fmQuizPath} className="font-medium underline">
                Take the FM app quiz
              </Link>
              .
            </div>
          )}
          {eligibility && eligibility.fmAppQuizPassed && !eligibility.isApprovedDriver && !managerOverrideReady && (
            <div className="mb-4 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700">
              Quiz passed — ask EHS to finish your approved-driver file (assessments + attestation) if you need to be designated yourself.
            </div>
          )}
          <form ref={vrFormRef} onSubmit={(e) => void handleVehicleRequest(e)} className="space-y-4">
            <EhsCompliantDriverPickerField
              organizationId={organizationId}
              value={designatedOperator}
              onChange={setDesignatedOperator}
              required={!driverOverrideReady}
              disabled={driverOverrideReady}
              helperText="Scoped to the organisation in the sidebar. Search the full EHS register; only Ready on-road operators (including FM app quiz pass) can be submitted. Incomplete files stay in the list with the reason they are blocked."
            />
            {driverOverrideReady && (
              <p className="text-xs text-amber-800 rounded-md border border-amber-100 bg-amber-50/80 px-2 py-1.5">
                Driver override is active — type the driver's name in the override box below (not yet on the approved-driver register). The override and reason are logged.
              </p>
            )}
            <div className="max-w-xl">
                <EntityPickerField
                  label="Approved mission"
                  required
                  value={selectedMissionId}
                  onChange={selectMissionForRequest}
                  modalTitle="Pick an approved mission"
                  modalDescription="Only management-approved missions are listed. Create one above and wait for approval if you don't see it."
                  searchPlaceholder="Search by title, destination, dates…"
                  placeholder={missionsLoading ? "Loading…" : "Select an approved mission…"}
                  loading={missionsLoading}
                  showCount
                  options={approvedMissions.map<EntityPickerOption>((m) => ({
                    value: m.id,
                    label: (m.title?.trim() || m.destination).slice(0, 96),
                    description: `${m.ref ? `${m.ref} · ` : ""}${m.destination}${m.departure_date ? ` · ${m.departure_date}` : ""}${
                      m.return_date ? ` → ${m.return_date}` : ""
                    }`,
                    meta: m.required_vehicle_class ? `Class: ${m.required_vehicle_class}` : "Approved",
                    metaTone: "success",
                    searchTokens: [
                      m.ref ?? "",
                      m.id,
                      m.title,
                      m.destination,
                      m.departure_date,
                      m.return_date,
                      m.required_vehicle_class ?? "",
                      m.mission_profile ?? "",
                      m.trip_shape ?? "",
                      missionRouteSummary(m),
                    ],
                  }))}
                  emptyState={
                    <span>
                      No approved missions yet. Submit one in step 1 and wait for management approval.
                    </span>
                  }
                />
                {!missionsLoading && approvedMissions.length === 0 && (
                  <p className="text-xs text-amber-800 mt-1">
                    No approved missions yet. Create a mission above and wait for management approval.
                  </p>
                )}
              </div>
              {selectedMission && (
                <div className="text-sm text-zinc-700 rounded-md border border-zinc-200 bg-zinc-50/80 px-3 py-2">
                  <span className="text-zinc-500">Mission: </span>
                  {selectedMission.destination} · {selectedMission.departure_date}
                  <span className="ml-2 text-zinc-500">· {tripShapeLabel(selectedMission.trip_shape)}</span>
                  <div className="text-xs text-zinc-600 mt-1">
                    <span className="font-medium">Route:</span> {missionRouteSummary(selectedMission)}
                  </div>
                </div>
              )}
              {openRequests.length > 0 && (
                <div
                  className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-3 text-sm text-amber-950 space-y-3"
                  data-testid="open-request-prompt"
                >
                  <p className="font-medium">
                    This mission already has {openRequests.length === 1 ? "a vehicle request" : `${openRequests.length} vehicle requests`}.
                    If you started over because something went wrong, fix or replace it instead of adding another.
                  </p>
                  <ul className="space-y-2">
                    {openRequests.map((r) => (
                      <li key={r.id} className="rounded-md border border-amber-200 bg-white px-3 py-2">
                        <div className="text-zinc-900">{r.purpose || "(no purpose)"}</div>
                        <div className="text-xs text-zinc-600">
                          {r.id.slice(0, 8)} · {r.requestedByName || "Unknown"} · {formatOpenRequestTime(r.createdAt)} ·{" "}
                          {r.allocated
                            ? `Vehicle allocated${r.assignedVehicleCode ? `: ${r.assignedVehicleCode}` : ""}`
                            : "Waiting for a vehicle"}
                        </div>
                        {!r.allocated && r.requestedById === userId && (
                          <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant={resumingRequestId === r.id ? "default" : "outline"}
                            className="mt-2"
                            onClick={() => void resumeOpenRequest(r.id)}
                          >
                            {resumingRequestId === r.id ? "Editing this request" : "Resume and fix this request"}
                          </Button>
                          <Button
                            type="button" size="sm" className="mt-2"
                            variant={openResolution === "supersede" && replacingRequestId === r.id ? "default" : "outline"}
                            onClick={() => {
                              setOpenResolution("supersede");
                              setReplacingRequestId(r.id);
                              setResumingRequestId(null);
                            }}
                          >
                            {openResolution === "supersede" && replacingRequestId === r.id ? "Replacing this request" : "Cancel this one and submit the new request"}
                          </Button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={openResolution === "separate" ? "default" : "outline"}
                      onClick={() => {
                        setOpenResolution("separate");
                        setResumingRequestId(null);
                      }}
                    >
                      This is a separate request
                    </Button>
                  </div>
                  {replaceableRequests.length === 0 && (
                    <p className="text-xs text-amber-900">
                      No earlier request can be replaced here. Only your own unallocated request is eligible; ask Fleet if another request needs to change.
                    </p>
                  )}
                  {openRequests.some((r) => r.requestedById !== userId) && (
                    <p className="text-xs text-amber-900">
                      A request filed by someone else can only be changed by them or by fleet.
                    </p>
                  )}
                  {openResolution === "separate" && (
                    <textarea
                      value={separateReason}
                      onChange={(e) => setSeparateReason(e.target.value)}
                      rows={2}
                      placeholder="Why is this a separate request? e.g. second vehicle for the crew"
                      className="w-full rounded-md border border-amber-300 bg-white px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                    />
                  )}
                </div>
              )}
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Input name="purpose" label="Purpose *" required placeholder="e.g. Site delivery" />
                <div className="flex flex-col gap-1.5 sm:col-span-1">
                  <label className="text-sm font-medium text-zinc-700">Requested for</label>
                  <select
                    value={requestedForChoice}
                    onChange={(e) => setRequestedForChoice(e.target.value)}
                    className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm"
                  >
                    <option value="">Myself / same as requester</option>
                    {departments.map((d) => (
                      <option key={d.code} value={d.code}>
                        {d.label}
                      </option>
                    ))}
                    <option value="__other__">Other…</option>
                  </select>
                  {requestedForChoice === "__other__" && (
                    <Input
                      label=""
                      value={requestedForOther}
                      onChange={(e) => setRequestedForOther(e.target.value)}
                      placeholder="Team or person"
                    />
                  )}
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <Input name="passengers" label="Passengers" placeholder="Number or names" />
                <Select name="priority" label="Priority">
                  <option value="normal">Normal</option>
                  <option value="low">Low</option>
                  <option value="high">High</option>
                </Select>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                {!selectedMission?.required_vehicle_class?.trim() ? (
                  <Select name="requiredVehicleClass" label="Vehicle type needed *" required>
                    <option value="" disabled>
                      Select type…
                    </option>
                    {(Object.values(ASSET_CLASS) as AssetClass[]).map((c) => (
                      <option key={c} value={c}>
                        {ASSET_CLASS_LABELS[c]}
                      </option>
                    ))}
                  </Select>
                ) : (
                  <div className="rounded-lg border border-zinc-100 bg-zinc-50/80 px-3 py-2 text-sm text-zinc-700">
                    <span className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Vehicle class (from mission)</span>
                    <div className="font-medium text-zinc-900 mt-0.5">
                      {ASSET_CLASS_LABELS[selectedMission.required_vehicle_class as AssetClass] ??
                        selectedMission.required_vehicle_class}
                    </div>
                    <input type="hidden" name="requiredVehicleClass" value={selectedMission.required_vehicle_class} />
                  </div>
                )}
                <Input name="loadoutDescription" label="Loadout / equipment" placeholder="For this vehicle request" />
              </div>
              <Input name="notes" label="Notes" placeholder="Additional information" />
              {showOverridePanel && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2">
                  <label className="flex items-start gap-2 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={overrideEnabled}
                      onChange={(e) => setOverrideEnabled(e.target.checked)}
                      className="mt-1"
                    />
                    <span>
                      <span className="font-medium text-amber-900">
                        {canOverride ? "Manager / approver override" : "Driver approval override"}
                      </span>
                      <span className="block text-xs text-amber-800">
                        {canOverride
                          ? "Bypass the EHS-approved-driver gate or the approved-mission requirement."
                          : "Use a driver who is not yet on the EHS approved-driver register (e.g. no approved drivers exist for this country yet)."}{" "}
                        Use sparingly. Override and reason are logged with this request.
                      </span>
                    </span>
                  </label>
                  {overrideEnabled && (
                    <>
                      <textarea
                        value={overrideReason}
                        onChange={(e) => {
                          setOverrideReason(e.target.value);
                          if (vrFormError) setVrFormError("");
                        }}
                        rows={2}
                        placeholder="Why are you bypassing? (e.g. no approved drivers in ZM yet; licence checked offline by fleet lead)"
                        className="w-full rounded-md border border-amber-300 bg-white px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                      />
                      <p className={`text-xs ${overrideReason.trim().length >= 8 ? "text-emerald-700" : "text-amber-700"}`}>
                        {overrideReason.trim().length}/8 characters
                        {overrideReason.trim().length < 8
                          ? ` — ${8 - overrideReason.trim().length} more needed`
                          : " — OK"}
                      </p>
                      {!designatedOperator?.id && (
                        <input
                          type="text"
                          value={driverOverrideName}
                          onChange={(e) => setDriverOverrideName(e.target.value)}
                          placeholder="Driver's name (staff member not yet on the approved-driver register)"
                          className="w-full rounded-md border border-amber-300 bg-white px-2 py-1.5 text-sm"
                        />
                      )}
                    </>
                  )}
                </div>
              )}
              {vrFormError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{vrFormError}</div>
              )}
              <div className="flex gap-3">
                <Button type="submit" disabled={vrSubmitting} size="lg" className="min-h-[48px] touch-manipulation">
                  {vrSubmitting
                    ? "Submitting…"
                    : openResolution === "resume"
                      ? "Save changes to request"
                      : openResolution === "supersede"
                        ? "Replace and submit"
                        : openResolution === "separate"
                          ? "Submit separate request"
                          : "Submit vehicle request"}
                </Button>
                <Button type="button" variant="outline" onClick={onCancel} size="lg" className="min-h-[48px]">
                  Cancel
                </Button>
              </div>
            </form>
        </CardContent>
      </Card>
    </div>
  );
}
