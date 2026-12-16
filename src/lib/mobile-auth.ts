/**
 * Helpers for the lightweight Android client (`/api/mobile/*`).
 *
 * The app authenticates with a Bearer access token instead of cookies. The
 * existing cookie-based handlers are reused unchanged by re-wrapping the token
 * as the cookie they already understand, so role checks, viewer project
 * filtering and the dashboard cache all behave exactly as on the web.
 */

export const NO_STORE = { "Cache-Control": "no-store" } as const;

/** Access tokens are JWTs; refuse anything absurd before it reaches Supabase. */
const MAX_TOKEN_LENGTH = 4096;

export function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/.exec(header.trim());
  if (!match) return null;
  const token = match[1];
  return token.length > 0 && token.length <= MAX_TOKEN_LENGTH ? token : null;
}

/** Same URL, but carrying the token as the cookie the web handlers read. */
export function asCookieRequest(request: Request, accessToken: string): Request {
  return new Request(request.url, {
    method: "GET",
    headers: { cookie: `sb-access-token=${accessToken}` },
  });
}

export function clientIp(request: Request): string {
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim().slice(0, 64);
  return (request.headers.get("x-nf-client-connection-ip") || "unknown").slice(0, 64);
}

/**
 * Best-effort in-memory brute-force guard (per server instance). Supabase Auth
 * applies its own limits too; this just stops cheap repeated guessing.
 */
const attempts = new Map<string, { count: number; resetAt: number }>();
const WINDOW_MS = 10 * 60_000;
const MAX_FAILURES = 8;

export function loginBlockedForMs(key: string): number {
  const entry = attempts.get(key);
  if (!entry) return 0;
  if (Date.now() >= entry.resetAt) {
    attempts.delete(key);
    return 0;
  }
  return entry.count >= MAX_FAILURES ? entry.resetAt - Date.now() : 0;
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now >= entry.resetAt) {
    // Keep the map bounded on long-lived instances.
    if (attempts.size > 5000) attempts.clear();
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export function clearLoginFailures(key: string): void {
  attempts.delete(key);
}
