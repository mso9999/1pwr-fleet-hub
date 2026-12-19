import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getVerifiedFleetUser, canManageEhsApprovedDrivers } from "@/lib/server-auth";
import { isEhsDepartment } from "@/lib/fleet-roles";
import { EHS_DRIVER_MEDIA_ENTITY } from "@/lib/ehs-driver-media";
import { DEFAULT_OPERATOR_CATEGORY } from "@/lib/ehs-operator-categories";
import {
  evaluateOperatorCompliance, provisionalDriverExpiry, provisionalDriverPrerequisites, provisionalLicenceBasis,
  type EhsDriverRow, type EhsOperatorAuthorization,
} from "@/lib/ehs-approved-drivers";
import { actorFrom, recordMutation } from "@/lib/record-mutation-log";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getVerifiedFleetUser(request);
  if (!user) return NextResponse.json({ error: "Sign in to continue." }, { status: 401 });
  const superadmin = user.role.toLowerCase() === "superadmin";
  if (!canManageEhsApprovedDrivers(user.role, user.department) ||
      (!superadmin && user.role.toLowerCase() !== "ehs_manager" && !isEhsDepartment(user.department))) {
    return NextResponse.json({ error: "Only EHS or a superadmin can issue or revoke provisional approval." }, { status: 403 });
  }
  const body = await request.json().catch(() => null);
  const action = body?.action;
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!["issue", "revoke"].includes(action) || reason.length < 8 || reason.length > 500 ||
      (action === "issue" && body?.licenceClassConfirmed !== true)) {
    return NextResponse.json({ error: "Choose issue or revoke, enter a reason (8–500 characters), and for issuance confirm the licence class and transmission entitlement." }, { status: 400 });
  }
  const { id } = await params;
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM ehs_approved_drivers WHERE id = ?").get(id) as EhsDriverRow | undefined;
    if (!row || (!superadmin && row.organization_id !== user.organizationId)) {
      return NextResponse.json({ error: "Operator not found in your scope." }, { status: 404 });
    }
    const now = new Date();
    const stamp = now.toISOString();
    let expiry = row.provisional_expires_at ?? null;
    if (action === "issue") {
      if (row.email.trim().toLowerCase() === user.email.trim().toLowerCase()) {
        return NextResponse.json({ error: "You cannot issue your own provisional approval." }, { status: 403 });
      }
      if (row.provisional_issued_at) {
        return NextResponse.json({ error: "A provisional approval was already issued. Complete full EHS approval instead." }, { status: 409 });
      }
      const authorizations = db.prepare("SELECT * FROM ehs_operator_authorizations WHERE operator_id = ?")
        .all(id) as EhsOperatorAuthorization[];
      const licence = db.prepare("SELECT COUNT(*) AS count FROM media_attachments WHERE entity_type = ? AND entity_id = ?")
        .get(EHS_DRIVER_MEDIA_ENTITY, id) as { count: number };
      const input = { row, authorizations, licenceMediaCount: licence.count, referenceNow: now };
      const blockers = provisionalDriverPrerequisites(input);
      if (evaluateOperatorCompliance(input).ready || blockers.length) {
        return NextResponse.json({ error: blockers.join(" ") || "This driver already has full approval." }, { status: 409 });
      }
      expiry = provisionalDriverExpiry(now);
      db.prepare(`UPDATE ehs_approved_drivers SET provisional_issued_at = ?, provisional_expires_at = ?,
        provisional_issued_by = ?, provisional_reason = ?, provisional_licence_basis = ? WHERE id = ?`)
        .run(stamp, expiry, user.id, reason, provisionalLicenceBasis(input), id);
    } else {
      if (!row.provisional_issued_at || row.provisional_revoked_at || row.provisional_completed_at) {
        return NextResponse.json({ error: "There is no outstanding provisional approval to revoke." }, { status: 409 });
      }
      db.prepare("UPDATE ehs_approved_drivers SET provisional_revoked_at = ? WHERE id = ?").run(stamp, id);
    }
    recordMutation(db, {
      entityType: "ehs_approved_driver", entityId: id, organizationId: row.organization_id,
      actor: actorFrom(user), action: action === "issue" ? "approve" : "reject", reason,
      before: { issuedAt: row.provisional_issued_at, expiresAt: row.provisional_expires_at, revokedAt: row.provisional_revoked_at },
      after: { kind: "provisional_driver_approval", category: DEFAULT_OPERATOR_CATEGORY,
        issuedAt: action === "issue" ? stamp : row.provisional_issued_at, expiresAt: expiry,
        revokedAt: action === "revoke" ? stamp : null, licenceClassConfirmed: action === "issue" },
    });
    return NextResponse.json({ expiresAt: expiry, revokedAt: action === "revoke" ? stamp : null });
  }).immediate();
}
