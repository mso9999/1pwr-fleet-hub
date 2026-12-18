import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getVerifiedFleetUser } from "@/lib/server-auth";
import { holdsFleetLeadForOrg } from "@/lib/fleet-lead-scope";
import { buildRecoveryLoginPrompt, ownsFleetTriage } from "@/lib/recovery-login-prompt";
import { isFleetTeamDepartment, isExecutiveRole } from "@/lib/fleet-roles";
import { loadRecovery, parseRecoveryReview } from "@/lib/recovery-triage";

function hasSitrepKey(req: NextRequest): boolean {
  const expected = Buffer.from(process.env.FLEET_SITREP_REVIEW_KEY?.trim() || "");
  const provided = Buffer.from(req.headers.get("x-fleet-sitrep-key")?.trim() || "");
  return expected.length >= 32 && expected.length === provided.length && timingSafeEqual(expected, provided);
}

export async function GET(req: NextRequest) {
  const org = req.nextUrl.searchParams.get("org")?.trim() || "";
  const loginPrompt = req.nextUrl.searchParams.get("prompt") === "1";
  if (loginPrompt || !hasSitrepKey(req)) {
    const user = await getVerifiedFleetUser(req);
    if (!user) return NextResponse.json({ error: "Sign in to Fleet Hub" }, { status: 401 });
    if (user.organizationId !== org && !isExecutiveRole(user.role)) {
      return NextResponse.json({ error: "Country not available to this account" }, { status: 403 });
    }
    if (loginPrompt && (user.organizationId !== org || !ownsFleetTriage(
      user.role, isFleetTeamDepartment(user.department), holdsFleetLeadForOrg(getDb(), org, user),
    ))) return new NextResponse(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  }
  const db = getDb();
  const queue = loadRecovery(db, org);
  if (!queue) return NextResponse.json({ error: "Country not found" }, { status: 404 });
  const last = db.prepare(`SELECT basis, sitrep_reference AS sitrepReference, adjustments, reviewed_at AS reviewedAt
    FROM fleet_recovery_reviews WHERE organization_id = ? ORDER BY reviewed_at DESC, rowid DESC LIMIT 1`)
    .get(org) as { basis: string; sitrepReference: string; adjustments: string; reviewedAt: string } | undefined;
  const review = last ? {
    sitrepReference: last.sitrepReference, reviewedAt: last.reviewedAt, current: last.basis === queue.basis,
    adjustments: last.basis === queue.basis ? JSON.parse(last.adjustments) : [],
  } : null;
  if (loginPrompt) {
    return NextResponse.json({ org: queue.org, prompt: buildRecoveryLoginPrompt(queue.rows, review) },
      { headers: { "Cache-Control": "private, no-store" } });
  }
  return NextResponse.json({ ...queue, review }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(req: NextRequest) {
  if (!hasSitrepKey(req)) return NextResponse.json({ error: "SITREP review credentials required" }, { status: 401 });
  const body = await req.json().catch(() => null);
  if (!body || typeof body.organizationId !== "string") {
    return NextResponse.json({ error: "organizationId required" }, { status: 400 });
  }
  const db = getDb();
  return db.transaction(() => {
    const queue = loadRecovery(db, body.organizationId);
    if (!queue) return NextResponse.json({ error: "Country not found" }, { status: 404 });
    if (queue.basis !== body.basis) {
      return NextResponse.json({ error: "Recovery evidence changed. Review the latest snapshot." }, { status: 409 });
    }
    const review = parseRecoveryReview(body, new Set(queue.rows.map((row) => row.id)));
    if (!review) return NextResponse.json({ error: "Invalid SITREP review or adjustment" }, { status: 400 });
    const adjustments = JSON.stringify(review.adjustments);
    const previous = db.prepare(`SELECT basis, adjustments, reviewed_at AS reviewedAt
      FROM fleet_recovery_reviews WHERE organization_id = ? AND sitrep_reference = ?`)
      .get(queue.org.id, review.sitrepReference) as { basis: string; adjustments: string; reviewedAt: string } | undefined;
    if (previous) {
      if (previous.basis !== queue.basis || previous.adjustments !== adjustments) {
        return NextResponse.json({ error: "Review already recorded for this SITREP; use a new revision reference." }, { status: 409 });
      }
      return NextResponse.json({ ok: true, reviewedAt: previous.reviewedAt });
    }
    const reviewedAt = new Date().toISOString();
    db.prepare(`INSERT INTO fleet_recovery_reviews (organization_id, sitrep_reference, basis, adjustments, reviewed_at)
      VALUES (?, ?, ?, ?, ?)`).run(queue.org.id, review.sitrepReference, queue.basis, adjustments, reviewedAt);
    return NextResponse.json({ ok: true, reviewedAt }, { status: 201 });
  }).immediate();
}
