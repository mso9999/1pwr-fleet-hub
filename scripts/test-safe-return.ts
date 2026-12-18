import assert from "node:assert/strict";
import { safeReturnPath, nexusSignInUrl } from "../src/lib/safe-return";

const kept = ["/missions/abc123?tab=crew#stops", "/trips/checkout?vehicle=LS-T001", "/", "/fleet/vehicles?q=a%20b"];
for (const p of kept) assert.equal(safeReturnPath(p), p, p);

const refused = [
  null, undefined, "", "https://evil.example/x", "evil.example", "javascript:alert(1)",
  "//evil.example", "/\\evil.example", "/\\/evil.example", "/%2F%2Fevil.example", "/%5Cevil.example",
  "%2F%2Fevil.example", "/%252F%252Fevil.example", "/x\r\nLocation: https://evil.example", "/x%0d%0aa",
  "/sso?return=/sso", "/SSO", "/login?fallback=1", "/login/", "/%E0%A4%A", "/" + "a".repeat(2100),
];
for (const p of refused) assert.equal(safeReturnPath(p as string), "/", String(p));

const url = new URL(nexusSignInUrl("/missions/abc123?tab=crew#stops"));
assert.equal(url.origin, "https://nexus.1pwrafrica.com");
const receiver = new URL(url.searchParams.get("redirect_uri")!);
assert.equal(receiver.origin + receiver.pathname, "https://fm.1pwrafrica.com/sso");
assert.equal(receiver.searchParams.get("return"), "/missions/abc123?tab=crew#stops");
assert.equal(new URL(new URL(nexusSignInUrl("//evil.example")).searchParams.get("redirect_uri")!).search, "", "unsafe return omitted");

console.log("safe-return: OK");
