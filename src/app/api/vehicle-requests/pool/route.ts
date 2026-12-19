import { NextRequest, NextResponse } from "next/server";
import type Database from "better-sqlite3";
import { getDb } from "@/lib/db";
import { vehicleOperableByOrgSql } from "@/lib/vehicle-org-scope";
import { requireFleetUser } from "@/lib/api-guard";

function loadOperationalVehiclesForPool(
  db: Database.Database,
  org: string
): Array<Record<string, unknown>> {
  // Include deployed: vehicles on active trips are still part of the visible fleet pool (same as trips UI / dashboard KPIs).
  // Operating scope: seconded-in vehicles are allocatable here, seconded-out ones are not.
  const scope = vehicleOperableByOrgSql(org);
  const full = `
    SELECT id, code, make, model, year, asset_class, status, pool, assigned_team, current_location
    FROM vehicles
    WHERE ${scope.sql} AND status IN ('operational', 'deployed')
    ORDER BY pool, code
  `;
  try {
    return db.prepare(full).all(...scope.params) as Array<Record<string, unknown>>;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("no such column")) throw e;
    const rows = db
      .prepare(
        `
      SELECT id, code, make, model, asset_class, status, current_location
      FROM vehicles
      WHERE ${scope.sql} AND status IN ('operational', 'deployed')
      ORDER BY code
    `
      )
      .all(...scope.params) as Array<Record<string, unknown>>;
    return rows.map((v) => ({
      ...v,
      year: null,
      pool: "general",
      assigned_team: "",
    }));
  }
}

/**
 * GET /api/vehicle-requests/pool
 *
 * Returns the operational vehicle pool grouped by pool category,
 * with upcoming request conflicts for capacity planning.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;

  try {
    const db = getDb();
    const org = request.nextUrl.searchParams.get("org") || "1pwr_lesotho";

    const vehicles = loadOperationalVehiclesForPool(db, org);

    const pendingRequests = db
      .prepare(
        `
    SELECT vr.id, vr.departure_date, vr.return_date, vr.destination, vr.requested_by_name,
           vr.required_vehicle_class, vr.priority, vr.status, vr.assigned_vehicle_id,
           av.code as assigned_vehicle_code
    FROM vehicle_requests vr
    LEFT JOIN vehicles av ON vr.assigned_vehicle_id = av.id
    WHERE vr.organization_id = ? AND vr.status IN ('requested', 'approved', 'assigned')
    ORDER BY vr.departure_date ASC
  `
      )
      .all(org);

    const pools: Record<string, typeof vehicles> = {};
    for (const v of vehicles) {
      const pool = (v.pool as string) || "general";
      if (!pools[pool]) pools[pool] = [];
      pools[pool].push(v);
    }

    const operable = vehicleOperableByOrgSql(org);
    const statusCounts = db
      .prepare(`SELECT status, COUNT(*) as count FROM vehicles WHERE ${operable.sql} GROUP BY status`)
      .all(...operable.params) as Array<{ status: string; count: number }>;

    return NextResponse.json({
      pools,
      availableCount: vehicles.length,
      statusCounts: Object.fromEntries(statusCounts.map((r) => [r.status, r.count])),
      pendingRequests,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[api/vehicle-requests/pool GET]", err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
