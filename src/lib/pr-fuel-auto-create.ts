/**
 * Server-to-server call to PR System to create an auto-approved fuel purchase request (PO).
 */

export const DEFAULT_FUEL_PR_PAYMENT_METHOD = "cash";

export type AutoFuelPrRequest = {
  fleetMissionId: string;
  fleetTripId: string;
  organizationId: string;
  vehicleId: string;
  vehicleCode?: string;
  fuelBudget: number;
  fuelCurrency: string;
  fuelLiters?: number | null;
  paymentMethod?: string;
  status: "APPROVED";
  approver: {
    id: string;
    name: string;
    email?: string | null;
  };
  missionApproverUid?: string | null;
  missionApproverEmail?: string | null;
  missionCreatedById?: string | null;
  missionCreatedByEmail?: string | null;
  missionCreatedByFirebaseUid?: string | null;
  missionApprovedAt: string;
};

export type AutoFuelPrResponse = {
  prId: string;
  prNumber: string;
  status: string;
};

function integrationKey(): string {
  return process.env.FLEET_INTEGRATION_API_KEY?.trim() || "";
}

export function resolveFuelAutoCreateUrl(): string | null {
  const direct = process.env.PR_FUEL_AUTO_CREATE_URL?.trim();
  if (direct) return direct.replace(/\/$/, "");
  const base = process.env.PR_API_BASE_URL?.trim();
  if (!base) return null;
  return `${base.replace(/\/$/, "")}/api/integrations/v1/fuel-purchase-requests/auto`;
}

export async function requestAutoApprovedFuelPr(
  body: AutoFuelPrRequest
): Promise<{ ok: true; data: AutoFuelPrResponse } | { ok: false; error: string; retryable: boolean }> {
  const url = resolveFuelAutoCreateUrl();
  const key = integrationKey();
  if (!url || !key || key.length < 12) {
    return {
      ok: false,
      error: "PR fuel auto-create is not configured (PR_FUEL_AUTO_CREATE_URL or PR_API_BASE_URL + FLEET_INTEGRATION_API_KEY).",
      retryable: true,
    };
  }

  const payload = {
    fleetMissionId: body.fleetMissionId,
    fleetTripId: body.fleetTripId,
    organizationId: body.organizationId,
    vehicleId: body.vehicleId,
    vehicleCode: body.vehicleCode || "",
    amount: body.fuelBudget,
    currency: body.fuelCurrency,
    fuelLiters: body.fuelLiters ?? null,
    paymentMethod: body.paymentMethod || DEFAULT_FUEL_PR_PAYMENT_METHOD,
    status: body.status,
    approver: body.approver,
    mission_approver_uid: body.missionApproverUid ?? null,
    mission_approver_email: body.missionApproverEmail ?? body.approver.email ?? null,
    mission_created_by_id: body.missionCreatedById ?? null,
    mission_created_by_email: body.missionCreatedByEmail ?? null,
    mission_created_by_firebase_uid: body.missionCreatedByFirebaseUid ?? null,
    missionApprovedAt: body.missionApprovedAt,
    source: "fleet_hub_trip_creation",
  };

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Fleet-Integration-Key": key,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = {};
    }
    if (res.status === 409) {
      const prId = String(json.prId || json.pr_id || "").trim();
      const prNumber = String(json.prNumber || json.pr_number || "").trim();
      const status = String(json.status || "").toUpperCase();
      if (prId && status === "APPROVED") {
        return {
          ok: true,
          data: {
            prId,
            prNumber: prNumber || prId,
            status: "APPROVED",
          },
        };
      }
      const errMsg = String(json.error || json.message || text || "Conflict without approved fuel PO.").slice(
        0,
        500
      );
      return { ok: false, error: errMsg, retryable: false };
    }
    if (!res.ok) {
      const errMsg = String(json.error || json.message || text || `HTTP ${res.status}`).slice(0, 500);
      return { ok: false, error: errMsg, retryable: res.status >= 500 || res.status === 429 };
    }
    const prId = String(json.prId || json.pr_id || "").trim();
    const prNumber = String(json.prNumber || json.pr_number || "").trim();
    if (!prId) {
      return { ok: false, error: "PR system response missing prId.", retryable: true };
    }
    return {
      ok: true,
      data: {
        prId,
        prNumber: prNumber || prId,
        status: String(json.status || "APPROVED"),
      },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg.slice(0, 500), retryable: true };
  }
}