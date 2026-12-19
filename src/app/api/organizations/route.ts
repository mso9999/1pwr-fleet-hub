import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { requireFleetUser } from "@/lib/api-guard";

export async function GET(request: Request): Promise<NextResponse> {
  const guard = await requireFleetUser(request);
  if (!guard.user) return guard.response;

  const db = getDb();
  const rows = db
    .prepare(
      "SELECT id, name, code, country, currency, route_origin_lat, route_origin_lng, fuel_safety_factor, fuel_default_pump_price FROM organizations WHERE active = 1 ORDER BY name"
    )
    .all() as Array<{
      id: string;
      name: string;
      code: string;
      country: string;
      currency: string;
      route_origin_lat: number | null;
      route_origin_lng: number | null;
      fuel_safety_factor: number | null;
      fuel_default_pump_price: number | null;
    }>;
  return NextResponse.json(rows);
}
