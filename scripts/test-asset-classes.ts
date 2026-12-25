#!/usr/bin/env tsx
/** Motorcycle / tricycle asset classes. Run: npx tsx scripts/test-asset-classes.ts */
import assert from "node:assert/strict";
import { ASSET_CLASS, ASSET_CLASS_LABELS, assetClassLabel } from "../src/types";
import { assetClassToOperatorCategory, isKnownOperatorCategory } from "../src/lib/ehs-operator-categories";

assert.equal(ASSET_CLASS.MOTORCYCLE, "motorcycle");
assert.equal(ASSET_CLASS.TRICYCLE, "tricycle");
for (const c of Object.values(ASSET_CLASS)) assert.ok(ASSET_CLASS_LABELS[c], `label for ${c}`);
assert.equal(assetClassLabel("motorcycle"), "Motorcycles");
// Bikes and tricycles need the motorcycle authorization, not the light-vehicle one.
for (const c of ["motorcycle", "tricycle", "MOTORCYCLE"]) {
  const cat = assetClassToOperatorCategory(c);
  assert.equal(cat, "motorcycle_onroad", c);
  assert.ok(cat && isKnownOperatorCategory(cat));
}
// Existing classes unchanged.
assert.equal(assetClassToOperatorCategory("4wd"), "fleet_vehicle_onroad");
assert.equal(assetClassToOperatorCategory("cargo-truck"), "fleet_vehicle_onroad_heavy");
assert.equal(assetClassToOperatorCategory("tractor"), "tractor");
assert.equal(assetClassToOperatorCategory("yellow-plant"), null);
console.log("asset-classes: ok");
