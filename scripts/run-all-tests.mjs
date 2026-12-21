#!/usr/bin/env node
// Runs every `test:*` script in package.json one after another and reports the failures at the end.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const names = Object.keys(pkg.scripts).filter((n) => n.startsWith("test:"));
const failed = [];
for (const name of names) {
  console.log(`\n=== npm run ${name} ===`);
  const res = spawnSync("npm", ["run", "--silent", name], { stdio: "inherit" });
  if (res.status !== 0) failed.push(name);
}
console.log(`\n${names.length - failed.length}/${names.length} test scripts passed`);
if (failed.length > 0) {
  console.error(`Failed: ${failed.join(", ")}`);
  process.exit(1);
}
