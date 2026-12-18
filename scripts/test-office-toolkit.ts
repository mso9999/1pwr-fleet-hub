import assert from "node:assert/strict";
import { OFFICE_TOOLKIT_ITEMS, officeToolkitStatusLabel, validateOfficeToolkit } from "../src/lib/office-toolkit";

const all = Object.fromEntries(OFFICE_TOOLKIT_ITEMS.map(([key]) => [key, true]));
assert.deepEqual(validateOfficeToolkit("returning", undefined, undefined), { ok: true, status: null });
assert.deepEqual(validateOfficeToolkit("departing", "within", undefined), { ok: true, status: "within_office_radius" });
assert.equal(validateOfficeToolkit("departing", undefined, all).ok, false);
assert.equal(validateOfficeToolkit("departing", "not-a-value", all).ok, false);
for (const coverage of ["outside", "unknown"] as const) {
  assert.deepEqual(validateOfficeToolkit("departing", coverage, all), { ok: true, status: `${coverage}_kit_confirmed` });
  assert.equal(validateOfficeToolkit("departing", coverage, null).ok, false);
  for (const [key, label] of OFFICE_TOOLKIT_ITEMS) {
    for (const nonConfirmation of [undefined, false, "true", 1]) {
      const result = validateOfficeToolkit("departing", coverage, { ...all, [key]: nonConfirmation });
      assert.equal(result.ok, false);
      if (!result.ok) assert.ok(result.error.includes(label));
    }
  }
}
assert.equal(officeToolkitStatusLabel(null), null, "Old checks are not marked as attested");
console.log("Office toolkit validation checks passed");

async function testCheckEndpoint() {
  const fs = await import("node:fs");
  const path = await import("node:path");
  // Test the real route without reading or editing any existing fleet data.
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".fleet-toolkit-test-"));
  process.env.DB_PATH = path.join(dir, "test.db");
  try {
    const [{ getDb }, { insertPlannedMission }, { organizationCalendarDate, missionSelectionId }, { POST }, { NextRequest }] = await Promise.all([
      import("../src/lib/db"),
      import("../src/lib/missions"),
      import("../src/lib/eligible-for-departure"),
      import("../src/app/api/driver-vehicle-checks/route"),
      import("next/server"),
    ]);
    const db = getDb();
    try {
      const organizationId = "1pwr_lesotho";
      const vehicleId = "toolkit-test-truck";
      db.prepare(`INSERT INTO vehicles (id, organization_id, code, make, model, license_plate, status)
                  VALUES (?, ?, 'TOOLKIT', 'Test', 'Truck', 'TEST', 'operational')`).run(vehicleId, organizationId);
      const today = organizationCalendarDate(db, organizationId);
      const missionId = insertPlannedMission(db, {
        organizationId, title: "Toolkit test", destination: "Test", departureDate: today, returnDate: today,
        missionType: "field", passengers: "", loadoutSummary: "", notes: "", createdById: "test", createdByName: "Test",
        missionProfile: "field", requiredVehicleClass: "",
      });
      db.prepare("UPDATE missions SET approval_status='approved', assigned_vehicle_id=? WHERE id=?").run(vehicleId, missionId);
      const base = { organizationId, vehicleId, direction: "departing", tripId: missionSelectionId(missionId) };
      const submit = (fields: Record<string, unknown>) => POST(new NextRequest("http://localhost/api/driver-vehicle-checks", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...base, ...fields }),
      }));
      for (const fields of [{}, { officeCoverage: "outside" }, { officeCoverage: "unknown", officeToolkitChecks: { ...all, adjustableWrench: false } }]) {
        const response = await submit(fields);
        assert.equal(response.status, 400);
        assert.equal((await response.json()).reason, "office_toolkit");
      }
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM driver_vehicle_checks").pluck().get(), 0);
      for (const [fields, expected] of [
        [{ officeCoverage: "within" }, "within_office_radius"],
        [{ officeCoverage: "outside", officeToolkitChecks: all }, "outside_kit_confirmed"],
        [{ officeCoverage: "unknown", officeToolkitChecks: all }, "unknown_kit_confirmed"],
        [{ direction: "returning", tripId: null }, null],
      ] as const) {
        const response = await submit(fields);
        const row = await response.json();
        assert.equal(response.status, 201, JSON.stringify(row));
        assert.equal(row.office_toolkit_status, expected);
      }
      console.log("Driver Vehicle Check API toolkit checks passed");
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

testCheckEndpoint().catch((error) => { console.error(error); process.exitCode = 1; });
