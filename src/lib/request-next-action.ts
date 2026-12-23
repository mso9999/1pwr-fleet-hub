/**
 * "Next action" button per row of the /vehicle-requests tile lists.
 *
 * UI affordance only: every permission flag comes from the same server predicates the routes use
 * (GET /api/me/mission-request-can-approve -> canApproveMissionRequests, canReserveMissionVehicleForOrg,
 * canArbitrateMissionCapacity). Create trip / Start trip use src/lib/trip-permissions.ts, the same helper the
 * trip routes enforce with a 403. The server stays the source of truth.
 *
 * Client-safe pure functions; tested in scripts/test-tile-next-action.ts and scripts/test-trip-permissions.ts.
 */
import { isFleetManagementRole } from "@/lib/fleet-roles";
import { resolveMissionNextOwner, type MissionNextOwnerInput } from "@/lib/mission-next-owner";
import { isPastReturn } from "@/lib/request-row-label";
import type { RequestTileKey } from "@/lib/request-tiles";
import { canCreateTripForMission, canStartTrip as canStartTripPermitted, type TripActor } from "@/lib/trip-permissions";

export type NextActionKind =
  | "approve"
  | "resubmit"
  | "create_trip"
  | "allocate_vehicle"
  | "start_trip"
  | "check_in"
  | "cancel_trip"
  | "resolve_capacity"
  | "reactivate"
  | "review_request"
  | "assign_vehicle"
  | "none";

export type NextActionModal =
  | "approval"
  | "resubmit"
  | "allocate"
  | "capacity"
  | "reactivate"
  | "request_detail"
  | "cancel_trip";

export type WaitingRole = "approver" | "requestor" | "fleetLead" | "driver" | "management";

export type NextActionPerms = {
  canApprove?: boolean;
  canAllocateVehicle?: boolean;
  canArbitrateCapacity?: boolean;
  /** Fleet management for the org (same flag as `canFullEdit` from /api/me/mission-request-can-approve). */
  canFleetManage?: boolean;
};

export type NextActionUser = { id: string; role?: string | null; email?: string | null; name?: string | null } | null | undefined;

export type NextActionItem = MissionNextOwnerInput & {
  created_by_id?: string | null;
  return_date?: string | null;
  /** Set by GET /api/missions: the signed-in user is the trip's driver (same match as PR #18's isTripDriver). */
  viewer_is_trip_driver?: boolean | null;
  /** Mission facts + the viewer's own ids, attached by GET /api/missions so the UI can run the same trip-permissions helper as the server. */
  passengers?: string | null;
  personnel_manifest?: unknown;
  trip_driver_id?: string | null;
  designated_driver_register_ids?: string[] | null;
  viewer_hr_employee_ids?: string[] | null;
  viewer_driver_register_ids?: string[] | null;
  /** Set by GET /api/missions for a trip/mission past its planned end that is not closed out. */
  unclosed_kind?: "trip" | "mission" | null;
  /** Server verdict: the signed-in user may cancel this never-departed trip ("did not travel"). */
  unclosed_can_cancel?: boolean | null;
};

export type NextAction = {
  kind: NextActionKind;
  /** i18n path under requestNext.action.*; null when there is nothing to press. */
  labelKey: string | null;
  /** True when this user may perform it (render the button only then). */
  allowed: boolean;
  href?: string;
  modal?: NextActionModal;
  /** Set when the action belongs to someone this user is not: render the muted "Waiting on ..." label. */
  waitingOnRole?: WaitingRole;
  /** Trip is out and not checked in (existing next-owner `in_progress`). */
  needsCloseOut?: boolean;
  pastReturn?: boolean;
};

const lc = (v: unknown): string => String(v ?? "").trim().toLowerCase();

const NONE: NextAction = { kind: "none", labelKey: null, allowed: false };

function isCreator(item: { created_by_id?: string | null }, user: NextActionUser): boolean {
  return !!user?.id && String(item.created_by_id || "") === user.id;
}

function actorOf(item: NextActionItem, user: NextActionUser): TripActor {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    hrEmployeeIds: item.viewer_hr_employee_ids,
    driverRegisterIds: item.viewer_driver_register_ids,
  };
}

/** Create trip / Start trip use the same helper as POST /api/trips and POST /api/trips/[id]/depart (src/lib/trip-permissions.ts). */
function canCreateTrip(item: NextActionItem, user: NextActionUser): boolean {
  return canCreateTripForMission(actorOf(item, user), item);
}

function canStartTrip(item: NextActionItem, user: NextActionUser): boolean {
  return canStartTripPermitted(actorOf(item, user), { driver_id: item.trip_driver_id }, item);
}

/** Check in: fleet management / superadmin or the trip's driver only, matching PR #18's `canCheckInTrip`; the creator alone is NOT enough. */

function canCheckInTrip(item: NextActionItem, user: NextActionUser): boolean {
  const role = lc(user?.role);
  return isFleetManagementRole(role) || role === "superadmin" || !!item.viewer_is_trip_driver;
}

function waitingFor(kind: ReturnType<typeof resolveMissionNextOwner>["kind"]): WaitingRole | undefined {
  switch (kind) {
    case "await_approval":
      return "approver";
    case "create_trip":
      return "requestor";
    case "allocate_vehicle":
      return "fleetLead";
    case "checklist_or_depart":
    case "in_progress":
      return "driver";
    case "inactive":
      return "management";
    default:
      return undefined;
  }
}

function gated(action: Omit<NextAction, "allowed" | "waitingOnRole">, allowed: boolean, role?: WaitingRole): NextAction {
  return allowed ? { ...action, allowed: true } : { ...action, allowed: false, waitingOnRole: role };
}

/** Next action for a mission row shown in `tileKey`. `todayYmd` is UTC `YYYY-MM-DD`. */
export function nextActionFor(
  item: NextActionItem,
  tileKey: RequestTileKey,
  user: NextActionUser,
  perms: NextActionPerms,
  todayYmd: string
): NextAction {
  const owner = resolveMissionNextOwner(item);
  const role = waitingFor(owner.kind);
  const life = lc(item.lifecycle_status);
  const approval = lc(item.approval_status);

  switch (tileKey) {
    case "pending_approval":
      return gated({ kind: "approve", labelKey: null, modal: "approval" }, !!perms.canApprove, "approver");

    case "my_requests":
      if (approval === "revision_requested") {
        // PATCH resubmit: creator or superadmin.
        const ok = isCreator(item, user) || lc(user?.role) === "superadmin";
        return gated({ kind: "resubmit", labelKey: "requestNext.action.resubmit", modal: "resubmit" }, ok, "requestor");
      }
      if (approval === "approved" && owner.kind === "create_trip") {
        return gated(
          { kind: "create_trip", labelKey: "requestNext.action.createTrip", href: owner.href },
          canCreateTrip(item, user),
          "requestor"
        );
      }
      return { ...NONE, waitingOnRole: role };

    case "awaiting_trip":
      return gated(
        { kind: "create_trip", labelKey: "requestNext.action.createTrip", href: `/trips?mission=${encodeURIComponent(item.id)}` },
        canCreateTrip(item, user),
        "requestor"
      );

    case "awaiting_vehicle":
      return gated(
        { kind: "allocate_vehicle", labelKey: "requestNext.action.allocateVehicle", modal: "allocate" },
        !!perms.canAllocateVehicle,
        "fleetLead"
      );

    case "needs_close_out": {
      if (item.unclosed_kind === "mission") {
        // Approved mission whose trip was never created: same step as the "awaiting trip" tile.
        return gated(
          { kind: "create_trip", labelKey: "requestNext.action.createTrip", href: `/trips?mission=${encodeURIComponent(item.id)}` },
          canCreateTrip(item, user),
          "requestor"
        );
      }
      return nextActionFor(item, "active", user, perms, todayYmd);
    }

    case "active": {
      if (owner.kind === "in_progress") {
        return gated(
          {
            kind: "check_in",
            labelKey: "requestNext.action.checkIn",
            href: owner.href,
            needsCloseOut: true,
            pastReturn: isPastReturn(item, todayYmd),
          },
          canCheckInTrip(item, user),
          "driver"
        );
      }
      if (owner.kind === "checklist_or_depart") {
        return gated(
          { kind: "start_trip", labelKey: "requestNext.action.startTrip", href: owner.href },
          canStartTrip(item, user),
          "driver"
        );
      }
      if (owner.kind === "allocate_vehicle") {
        return gated(
          { kind: "allocate_vehicle", labelKey: "requestNext.action.allocateVehicle", modal: "allocate" },
          !!perms.canAllocateVehicle,
          "fleetLead"
        );
      }
      return NONE;
    }

    case "arbitration":
      if (life === "deferred" || life === "capacity_cancelled") {
        return gated(
          { kind: "reactivate", labelKey: "requestNext.action.reactivate", modal: "reactivate" },
          !!perms.canArbitrateCapacity,
          "management"
        );
      }
      // Defer / Cancel (capacity) are alternatives; the existing two buttons are kept, labelKey stays null.
      return gated({ kind: "resolve_capacity", labelKey: null, modal: "capacity" }, !!perms.canArbitrateCapacity, "management");

    case "expired":
      if (life === "archived_unclosed") {
        // Auto-archived because never closed out: fleet management (or capacity arbitrators) reactivate it.
        return gated(
          { kind: "reactivate", labelKey: "requestNext.action.reactivate", modal: "reactivate" },
          !!perms.canFleetManage || !!perms.canArbitrateCapacity,
          "management"
        );
      }
      if (life === "deferred" || life === "capacity_cancelled") {
        return gated(
          { kind: "reactivate", labelKey: "requestNext.action.reactivate", modal: "reactivate" },
          !!perms.canArbitrateCapacity,
          "management"
        );
      }
      // checkout_hold has its own route that no tile wires up: show who owns it, no button.
      return { ...NONE, waitingOnRole: life === "checkout_hold" ? "management" : undefined };

    case "rejected_withdrawn":
    default:
      return NONE;
  }
}

/**
 * Second button on a Needs close-out row: "Cancel trip (did not travel)", only for a trip that never departed.
 * `allowed` is the server's verdict (`unclosed_can_cancel`, same gate as POST /api/trips/{id}/cancel).
 */
export function cancelTripAction(item: NextActionItem): NextAction {
  const neverDeparted = item.unclosed_kind === "trip" && !String(item.trip_departed_at || "").trim();
  if (!neverDeparted) return NONE;
  return {
    kind: "cancel_trip",
    labelKey: "requestNext.action.cancelTrip",
    modal: "cancel_trip",
    allowed: !!item.unclosed_can_cancel,
  };
}

export type LogisticsRequestItem = {
  status?: string | null;
  assigned_vehicle_id?: string | null;
  display_assigned_vehicle_id?: string | null;
};

/**
 * Driver logistics (pool queue) row. Mirrors RequestDetailModal's own gates:
 * approve when status=requested && canApprove; assign/reserve when canAllocateVehicle and no vehicle yet.
 * The button opens that existing modal.
 */
export function nextActionForRequest(item: LogisticsRequestItem, perms: NextActionPerms): NextAction {
  const status = lc(item.status);
  const hasVehicle = !!String(item.display_assigned_vehicle_id || item.assigned_vehicle_id || "").trim();
  if (status === "requested" && perms.canApprove) {
    return { kind: "review_request", labelKey: "requestNext.action.reviewApprove", modal: "request_detail", allowed: true };
  }
  if ((status === "approved" || status === "requested") && !hasVehicle && perms.canAllocateVehicle) {
    return { kind: "assign_vehicle", labelKey: "requestNext.action.assignVehicle", modal: "request_detail", allowed: true };
  }
  if (status === "requested") return { ...NONE, kind: "review_request", waitingOnRole: "approver" };
  if (status === "approved" && !hasVehicle) return { ...NONE, kind: "assign_vehicle", waitingOnRole: "fleetLead" };
  return NONE;
}
