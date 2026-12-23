/**
 * Attach the signed-in user's Firebase ID token to every same-origin `/api/*`
 * request that does not already carry an Authorization header.
 *
 * Fleet Hub's internal API routes require a verified Fleet user
 * (`requireFleetUser`, src/lib/api-guard.ts). Most pages call `fetch("/api/…")`
 * directly, so the token is added here once instead of in every caller.
 * Cross-origin requests and requests with their own Authorization header
 * (or machine keys) are passed through unchanged; the token never leaves the
 * Fleet origin.
 */

type FetchArgs = [input: RequestInfo | URL, init?: RequestInit];

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** True for same-origin `/api/...` URLs (relative or absolute). */
export function isFleetApiUrl(raw: string, origin: string): boolean {
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return false;
  }
  return url.origin === origin && url.pathname.startsWith("/api/");
}

function hasAuthorization(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (init?.headers && new Headers(init.headers).has("authorization")) return true;
  if (typeof Request !== "undefined" && input instanceof Request && !init?.headers) {
    return input.headers.has("authorization");
  }
  return false;
}

/**
 * Pure helper: returns the fetch arguments with `Authorization: Bearer <token>`
 * added when the request targets this origin's `/api/` and has none.
 */
export function withFleetBearer(args: FetchArgs, origin: string, token: string | null): FetchArgs {
  const [input, init] = args;
  if (!token) return args;
  if (!isFleetApiUrl(requestUrl(input), origin)) return args;
  if (hasAuthorization(input, init)) return args;

  const base =
    init?.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined);
  const headers = new Headers(base);
  headers.set("Authorization", `Bearer ${token}`);
  return [input, { ...init, headers }];
}

let installed = false;

/** Wrap window.fetch once. `getToken` returns the current ID token or null. */
export function installFleetApiBearer(getToken: () => Promise<string | null>): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const args: FetchArgs = [input, init];
    if (!isFleetApiUrl(requestUrl(input), window.location.origin) || hasAuthorization(input, init)) {
      return original(input, init);
    }
    let token: string | null = null;
    try {
      token = await getToken();
    } catch {
      token = null;
    }
    return original(...withFleetBearer(args, window.location.origin, token));
  };
}
