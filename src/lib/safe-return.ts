/**
 * Safe same-site return path after Nexus sign-in (Nexus launch contract §3:
 * office-infra docs/nexus-overhaul/03-contracts.md). Same rules as AM's
 * am_safe_return_path: only a local absolute path with optional query/hash;
 * no scheme/host change, `//`, backslash (`/\x` acts as `//x`), control
 * characters or percent-encoded variants; never a sign-in page (no loops).
 */
export const DEFAULT_RETURN = "/";
const LOOP_PATHS = ["/sso", "/login"];

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return "\\"; // malformed encoding: treat as unsafe
  }
}

export function safeReturnPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 2048 || !raw.startsWith("/")) return DEFAULT_RETURN;
  const once = decodeOnce(raw);
  for (const form of [raw, once, decodeOnce(once)]) {
    // eslint-disable-next-line no-control-regex
    if (form.startsWith("//") || form.includes("\\") || /[\u0000-\u001f\u007f]/.test(form)) {
      return DEFAULT_RETURN;
    }
  }
  let url: URL;
  try {
    url = new URL(raw, "https://fm.invalid");
  } catch {
    return DEFAULT_RETURN;
  }
  if (url.origin !== "https://fm.invalid") return DEFAULT_RETURN;
  const path = decodeOnce(url.pathname).toLowerCase().replace(/\/+$/, "") || "/";
  if (LOOP_PATHS.some((p) => path === p || path.startsWith(p + "/"))) return DEFAULT_RETURN;
  return raw;
}

/** Nexus authorize URL that brings the user back to `returnPath` after sign-in. */
export function nexusSignInUrl(returnPath: string): string {
  const receiver = new URL("https://fm.1pwrafrica.com/sso");
  const safe = safeReturnPath(returnPath);
  if (safe !== DEFAULT_RETURN) receiver.searchParams.set("return", safe);
  return (
    "https://nexus.1pwrafrica.com/sso/authorize?tool=fm&redirect_uri=" +
    encodeURIComponent(receiver.toString())
  );
}
