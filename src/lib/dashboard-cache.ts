import { cacheGet, cacheSet } from "@/lib/cache";
import { getSupabaseServiceRole } from "@/lib/supabase";

/**
 * Durable dashboard payload cache (Supabase).
 *
 * Netlify function instances share no memory and have an ephemeral /
 * read-only filesystem, so the in-memory cache (lib/cache) dies on every
 * cold start — the first poll after a cold start had to redo the full
 * multi-second Ruijie rebuild before any sites appeared. This table keeps
 * the last healthy payload so a cold instance can answer instantly.
 */
const TABLE = "dashboard_cache";
const NOTIFIED_MEM_TTL_MS = 10 * 60_000;

function notifiedMemKey(userId: string): string {
  return `notified-hash:v1:${userId}`;
}

export interface DurableDashboard<T> {
  payload: T;
  builtAtMs: number;
}

export async function durableLoad<T>(
  userId: string
): Promise<DurableDashboard<T> | null> {
  try {
    const sb = getSupabaseServiceRole();
    const { data, error } = await sb
      .from(TABLE)
      .select("payload, built_at")
      .eq("user_id", userId)
      .maybeSingle();
    if (error || !data?.payload) return null;
    const builtAtMs = Date.parse(String(data.built_at || ""));
    if (!Number.isFinite(builtAtMs)) return null;
    const payload = data.payload as T;
    // Stub rows written by notifiedHashSet carry an empty payload object.
    if (
      !payload ||
      typeof payload !== "object" ||
      !Array.isArray((payload as { projects?: unknown[] }).projects)
    ) {
      return null;
    }
    return { payload, builtAtMs };
  } catch {
    return null;
  }
}

/**
 * Persist the last built payload. Best-effort, but a failure here is
 * expensive: without this row every cold start redoes the full rebuild and
 * a slow one turns into a gateway timeout (502) with an empty dashboard —
 * so the Supabase error is surfaced instead of being swallowed.
 */
export async function durableSave(
  userId: string,
  payload: unknown
): Promise<void> {
  try {
    const sb = getSupabaseServiceRole();
    // Partial upsert: only the provided columns are written, so an existing
    // notified_hash (Telegram claim) survives a payload refresh.
    const { error } = await sb
      .from(TABLE)
      .upsert(
        {
          user_id: userId,
          payload,
          built_at: new Date().toISOString(),
        },
        { onConflict: "user_id" }
      );
    if (error) {
      console.error(`durableSave(${userId}) failed:`, error.message);
    }
  } catch (e) {
    console.error(
      "durableSave threw:",
      e instanceof Error ? e.message : e
    );
  }
}

export async function durableClear(userId: string): Promise<void> {
  try {
    await getSupabaseServiceRole().from(TABLE).delete().eq("user_id", userId);
  } catch {
    // best-effort
  }
}

/**
 * Mark the durable payload as expired without deleting it, so the next
 * `/api/dashboard` load triggers a fresh rebuild while still keeping the old
 * payload as a `lastResort` fallback if Ruijie fails or rate-limits.
 */
export async function durableMarkStale(userId: string): Promise<void> {
  try {
    const sb = getSupabaseServiceRole();
    await sb
      .from(TABLE)
      .update({ built_at: "1970-01-01T00:00:00.000Z" })
      .eq("user_id", userId);
  } catch {
    // best-effort
  }
}

/** Last Telegram report fingerprint for this user (null = never sent). */
export async function notifiedHashGet(userId: string): Promise<string | null> {
  const mem = cacheGet<{ hash: string | null }>(notifiedMemKey(userId));
  if (mem !== undefined) return mem.hash;

  try {
    const sb = getSupabaseServiceRole();
    const { data, error } = await sb
      .from(TABLE)
      .select("notified_hash")
      .eq("user_id", userId)
      .maybeSingle();
    if (error || !data) {
      if (!error) cacheSet(notifiedMemKey(userId), { hash: null }, NOTIFIED_MEM_TTL_MS);
      return null;
    }
    const hash = typeof data.notified_hash === "string" ? data.notified_hash : null;
    cacheSet(notifiedMemKey(userId), { hash }, NOTIFIED_MEM_TTL_MS);
    return hash;
  } catch {
    return null;
  }
}

export async function notifiedHashSet(
  userId: string,
  hash: string
): Promise<void> {
  cacheSet(notifiedMemKey(userId), { hash }, NOTIFIED_MEM_TTL_MS);
  try {
    const sb = getSupabaseServiceRole();
    await sb
      .from(TABLE)
      .upsert({ user_id: userId, notified_hash: hash }, { onConflict: "user_id" });
  } catch {
    // best-effort — worst case a duplicate report is sent
  }
}
