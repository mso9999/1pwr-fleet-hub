import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { deleteTutorialSandboxMissionsAndTrips } from "@/lib/tutorial-sandbox";
import { requireFleetUser } from "@/lib/api-guard";

/**
 * Removes tutorial demo data: sandbox missions/reservations/trips, then vehicles whose code starts with TUT- and dependents.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;

  const body = (await request.json().catch(() => ({}))) as { organizationId?: string };
  const organizationId = body.organizationId || "1pwr_lesotho";
  const db = getDb();

  let sandbox = { deletedMissions: 0, deletedTrips: 0, deletedReservations: 0 };

  const vehicles = db
    .prepare(`SELECT id FROM vehicles WHERE organization_id = ? AND code LIKE 'TUT-%'`)
    .all(organizationId) as Array<{ id: string }>;

  let deletedVehicles = 0;

  const run = db.transaction(() => {
    sandbox = deleteTutorialSandboxMissionsAndTrips(db, organizationId);

    for (const { id: vehicleId } of vehicles) {
      const trips = db.prepare(`SELECT id FROM trips WHERE vehicle_id = ?`).all(vehicleId) as Array<{ id: string }>;
      for (const t of trips) {
        db.prepare(`DELETE FROM media_attachments WHERE entity_type = 'trip' AND entity_id = ?`).run(t.id);
        db.prepare(`DELETE FROM trip_stops WHERE trip_id = ?`).run(t.id);
        db.prepare(`DELETE FROM trip_odometer_readings WHERE trip_id = ?`).run(t.id);
        db.prepare(`DELETE FROM trips WHERE id = ?`).run(t.id);
      }

      const woIds = db.prepare(`SELECT id FROM work_orders WHERE vehicle_id = ?`).all(vehicleId) as Array<{ id: string }>;
      for (const w of woIds) {
        db.prepare(`DELETE FROM parts WHERE work_order_id = ?`).run(w.id);
      }
      db.prepare(`DELETE FROM work_orders WHERE vehicle_id = ?`).run(vehicleId);

      db.prepare(`DELETE FROM inspections WHERE vehicle_id = ?`).run(vehicleId);
      db.prepare(`DELETE FROM driver_vehicle_checks WHERE vehicle_id = ?`).run(vehicleId);
      db.prepare(`DELETE FROM field_issue_reports WHERE vehicle_id = ?`).run(vehicleId);
      db.prepare(`DELETE FROM scheduled_maintenance WHERE vehicle_id = ?`).run(vehicleId);
      db.prepare(`DELETE FROM post_deployment_checks WHERE vehicle_id = ?`).run(vehicleId);
      db.prepare(`DELETE FROM vehicle_tracking_reports WHERE vehicle_id = ?`).run(vehicleId);
      db.prepare(`DELETE FROM vehicle_requests WHERE vehicle_id = ? OR assigned_vehicle_id = ?`).run(vehicleId, vehicleId);

      db.prepare(`DELETE FROM vehicles WHERE id = ?`).run(vehicleId);
      deletedVehicles++;
    }
  });

  try {
    run();
  } catch (e) {
    console.error("[tutorial/cleanup]", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Cleanup failed" },
      { status: 500 }
    );
  }

  return NextResponse.json({
    ok: true,
    deletedVehicles,
    deletedSandboxMissions: sandbox.deletedMissions,
    deletedSandboxTrips: sandbox.deletedTrips,
    deletedSandboxReservations: sandbox.deletedReservations,
  });
}
