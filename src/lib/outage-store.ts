import { diskGet, diskSet } from "./disk-cache";
import { getSupabaseServiceRole } from "./supabase";

export type OutageSource = "device" | "observed";

export interface OutageEntry {
  /** Epoch ms when the ongoing outage started. */
  startedAt: number;
  /** Epoch ms when this site was last confirmed offline. */
  lastSeenAt: number;
  /**
   * "device"   = derived from Ruijie's real device `lastOnline` / warnlog.
   * "observed" = recorded from aggregate received-project counts (no Ruijie timestamp).
   */
  source: OutageSource;
}

export type OutageMap = Map<number, OutageEntry>;

const OUTAGE_TABLE = "outage_starts";
const FALLBACK_TABLE = "geo_cache";
const LEGACY_DISK_KEY = "outage-starts:v1";
/** Sentinel group_id in `outage_starts` recording last sync even when 0 sites are offline. */
const SYNC_MARKER_GROUP_ID = 0;

export interface LoadedOutageState {
  map: OutageMap;
  /** Epoch ms of the last durable reconciliation (0 = never persisted yet). */
  lastSyncedAt: number;
  /** True when loaded from geo_cache fallback (triggers one-time cleanup when primary saves). */
  fromFallback?: boolean;
}

/**
 * For device-backed sites (`source === "device"`), Ruijie provides authoritative
 * `lastOnline` timestamps on every fetch. Within this observation window we keep
 * an earlier start across partial device reboots; after a longer gap we trust
 * Ruijie's fresh `lastOnline` in case the site recovered and dropped again.
 *
 * Aggregate-only received sites (`source === "observed"`) have NO Ruijie
 * timestamp, so their `startedAt` is NEVER expired by an idle gap — it only
 * clears when Ruijie actually reports `offlineCount === 0`.
 */
export const CONTINUOUS_DEVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Drop entries for deleted/unmonitored groups unseen for 30 days. */
const UNMONITORED_GC_MS = 30 * 24 * 60 * 60 * 1000;

function fallbackKey(userId: string): string {
  return `outage-starts:v2:${userId}`;
}

function diskKey(userId: string): string {
  return `outage-starts:v2:${userId}`;
}

interface SerializedEntry {
  groupId: number;
  startedAt: number;
  lastSeenAt: number;
  source: OutageSource;
}

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code === "PGRST205" || error.code === "42P01") return true;
  const msg = (error.message || "").toLowerCase();
  return msg.includes("could not find the table") || msg.includes("does not exist");
}

function isValidEntry(
  e: Partial<OutageEntry> | null | undefined
): e is OutageEntry {
  return (
    !!e &&
    typeof e.startedAt === "number" &&
    Number.isFinite(e.startedAt) &&
    e.startedAt > 0 &&
    typeof e.lastSeenAt === "number" &&
    Number.isFinite(e.lastSeenAt) &&
    e.lastSeenAt > 0
  );
}

function normalizeSource(raw: unknown): OutageSource {
  return raw === "device" ? "device" : "observed";
}

function parseSerialized(raw: unknown): OutageMap {
  const map: OutageMap = new Map();
  if (!Array.isArray(raw)) return map;
  for (const item of raw) {
    if (Array.isArray(item) && item.length === 2) {
      const groupId = Number(item[0]);
      const entry = item[1] as Partial<OutageEntry>;
      if (Number.isFinite(groupId) && isValidEntry(entry)) {
        map.set(groupId, {
          startedAt: entry.startedAt,
          lastSeenAt: entry.lastSeenAt,
          source: normalizeSource(entry.source),
        });
      }
    } else if (item && typeof item === "object") {
      const obj = item as Partial<SerializedEntry>;
      const groupId = Number(obj.groupId);
      if (Number.isFinite(groupId) && isValidEntry(obj)) {
        map.set(groupId, {
          startedAt: obj.startedAt,
          lastSeenAt: obj.lastSeenAt,
          source: normalizeSource(obj.source),
        });
      }
    }
  }
  return map;
}

function serializeMap(map: OutageMap): SerializedEntry[] {
  const out: SerializedEntry[] = [];
  for (const [groupId, entry] of map) {
    out.push({
      groupId,
      startedAt: entry.startedAt,
      lastSeenAt: entry.lastSeenAt,
      source: entry.source,
    });
  }
  return out;
}

interface PersistedPayload {
  syncedAt: number;
  entries: SerializedEntry[];
}

function parsePersisted(raw: unknown, fallbackSyncedAt = 0): LoadedOutageState {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Partial<PersistedPayload>;
    const map = parseSerialized(obj.entries);
    const syncedAt =
      typeof obj.syncedAt === "number" && Number.isFinite(obj.syncedAt) && obj.syncedAt > 0
        ? obj.syncedAt
        : fallbackSyncedAt;
    return { map, lastSyncedAt: syncedAt };
  }
  const map = parseSerialized(raw);
  let maxSeen = fallbackSyncedAt;
  for (const e of map.values()) {
    if (e.lastSeenAt > maxSeen) maxSeen = e.lastSeenAt;
  }
  return { map, lastSyncedAt: maxSeen };
}

/**
 * Load durable outage start times for `userId`.
 *
 * Read order:
 *   1. Supabase `outage_starts` table (migration_v11)
 *   2. Supabase `geo_cache` fallback row (works immediately before migration_v11)
 *   3. Local `.cache/` disk copy (for local dev / offline fallback)
 */
export async function loadOutageStarts(userId: string): Promise<LoadedOutageState> {
  try {
    const sb = getSupabaseServiceRole();
    const { data, error } = await sb
      .from(OUTAGE_TABLE)
      .select("group_id, started_at, last_seen_at, source")
      .eq("user_id", userId);

    if (!error && Array.isArray(data) && data.length > 0) {
      const map: OutageMap = new Map();
      let lastSyncedAt = 0;
      for (const row of data) {
        const groupId = Number(row.group_id);
        const startedAt = Number(row.started_at);
        const lastSeenAt = Number(row.last_seen_at);
        if (Number.isFinite(lastSeenAt) && lastSeenAt > lastSyncedAt) {
          lastSyncedAt = lastSeenAt;
        }
        if (groupId === SYNC_MARKER_GROUP_ID) continue;
        if (
          Number.isFinite(groupId) &&
          Number.isFinite(startedAt) &&
          startedAt > 0 &&
          Number.isFinite(lastSeenAt) &&
          lastSeenAt > 0
        ) {
          map.set(groupId, {
            startedAt,
            lastSeenAt,
            source: normalizeSource(row.source),
          });
        }
      }
      return { map, lastSyncedAt };
    } else if (error && !isMissingTableError(error)) {
      console.warn("outage_starts load failed:", error.message);
    }

    const { data: fb, error: fbErr } = await sb
      .from(FALLBACK_TABLE)
      .select("value, stored_at")
      .eq("key", fallbackKey(userId))
      .maybeSingle();

    if (!fbErr && fb?.value !== undefined) {
      const storedMs = fb.stored_at ? Date.parse(String(fb.stored_at)) : 0;
      const parsed = parsePersisted(
        fb.value,
        Number.isFinite(storedMs) ? storedMs : 0
      );
      if (parsed.map.size > 0 || parsed.lastSyncedAt > 0) {
        return { ...parsed, fromFallback: true };
      }
    }
  } catch (e) {
    console.warn(
      "Durable outage_starts load threw:",
      e instanceof Error ? e.message : e
    );
  }

  const diskV2 = diskGet<unknown>(diskKey(userId));
  if (diskV2 !== undefined) {
    const parsed = parsePersisted(diskV2);
    if (parsed.map.size > 0 || parsed.lastSyncedAt > 0) return parsed;
  }

  return { map: new Map(), lastSyncedAt: 0 };
}

/**
 * Persist durable outage start times for `userId`.
 * Awaited so serverless runtimes (Netlify) never drop the write on exit.
 */
export async function saveOutageStarts(
  userId: string,
  map: OutageMap,
  removedGroupIds: number[] = [],
  syncedAt = Date.now(),
  opts?: { cleanupFallback?: boolean }
): Promise<void> {
  const serialized = serializeMap(map);
  const payload: PersistedPayload = { syncedAt, entries: serialized };
  // Best-effort local disk mirror (works on local/VPS; silently no-ops on read-only FS).
  diskSet(diskKey(userId), payload);

  try {
    const sb = getSupabaseServiceRole();
    const nowIso = new Date(syncedAt).toISOString();

    let savedToPrimary = false;
    let tableMissing = false;

    // Always upsert active outage rows + the group_id=0 sync marker so a
    // full recovery (0 active outages) still records `syncedAt`.
    const rows = [
      ...serialized.map((e) => ({
        user_id: userId,
        group_id: e.groupId,
        started_at: e.startedAt,
        last_seen_at: e.lastSeenAt,
        source: e.source,
        updated_at: nowIso,
      })),
      {
        user_id: userId,
        group_id: SYNC_MARKER_GROUP_ID,
        started_at: 0,
        last_seen_at: syncedAt,
        source: "meta",
        updated_at: nowIso,
      },
    ];
    const { error: upsertErr } = await sb
      .from(OUTAGE_TABLE)
      .upsert(rows, { onConflict: "user_id,group_id" });
    if (!upsertErr) {
      savedToPrimary = true;
    } else if (isMissingTableError(upsertErr)) {
      tableMissing = true;
    } else {
      console.warn("outage_starts upsert failed:", upsertErr.message);
    }

    if (!tableMissing && removedGroupIds.length > 0) {
      const { error } = await sb
        .from(OUTAGE_TABLE)
        .delete()
        .eq("user_id", userId)
        .in("group_id", removedGroupIds);
      if (!error) {
        savedToPrimary = true;
      } else if (isMissingTableError(error)) {
        tableMissing = true;
      } else {
        console.warn("outage_starts delete failed:", error.message);
      }
    }

    if (savedToPrimary && !tableMissing) {
      if (opts?.cleanupFallback) {
        await sb.from(FALLBACK_TABLE).delete().eq("key", fallbackKey(userId));
      }
      return;
    }

    // Fallback: persist full per-user state in `geo_cache` (already exists in
    // Supabase from migration_v8) so durability works immediately even before
    // migration_v11 is applied.
    const { error: fbErr } = await sb.from(FALLBACK_TABLE).upsert({
      key: fallbackKey(userId),
      value: payload,
      stored_at: nowIso,
    });
    if (fbErr) {
      console.warn("outage_starts fallback save failed:", fbErr.message);
    }
  } catch (e) {
    console.warn(
      "Durable outage_starts save threw:",
      e instanceof Error ? e.message : e
    );
  }
}

export interface PrevProjectSeed {
  groupId: number;
  offlineCount: number;
  oldestOffline?: number;
  hasDeviceLastOnline?: boolean;
}

/**
 * Seed `map` from a previous dashboard payload (including one past the UI
 * staleness threshold) ONLY when `map` is empty or older than `prevBuiltAt`.
 *
 * When `map` was already updated at or after `prevBuiltAt` (e.g. by a newer
 * build or the scheduled background sync), `map` is authoritative: a site
 * missing from `map` or with a newer `startedAt` genuinely recovered in
 * between, so stale `dashboard_cache` data must not resurrect the old outage.
 */
export function seedOutageStartsFromPrev(
  map: OutageMap,
  prevProjects: PrevProjectSeed[] | undefined,
  prevBuiltAt?: number,
  lastSyncedAt = 0
): void {
  if (!prevProjects?.length) return;
  const seenAt =
    typeof prevBuiltAt === "number" && Number.isFinite(prevBuiltAt) && prevBuiltAt > 0
      ? prevBuiltAt
      : 0;

  let maxMapSeenAt = lastSyncedAt;
  for (const entry of map.values()) {
    if (entry.lastSeenAt > maxMapSeenAt) maxMapSeenAt = entry.lastSeenAt;
  }
  if (maxMapSeenAt > 0 && (seenAt === 0 || maxMapSeenAt >= seenAt)) {
    return;
  }

  const effectiveSeenAt = seenAt || Date.now();
  for (const prevP of prevProjects) {
    if (prevP.offlineCount <= 0 || !prevP.oldestOffline || prevP.oldestOffline <= 0) {
      continue;
    }
    if (!map.has(prevP.groupId)) {
      const source: OutageSource = prevP.hasDeviceLastOnline ? "device" : "observed";
      map.set(prevP.groupId, {
        startedAt: prevP.oldestOffline,
        lastSeenAt: effectiveSeenAt,
        source,
      });
    }
  }
}

/**
 * One-time migration helper for local environments that still have legacy
 * `.cache/outage-starts:v1`: only seeds when the durable store has never been
 * synced yet and entries are still fresh within `CONTINUOUS_DEVICE_WINDOW_MS`.
 */
export function seedOutageStartsFromLegacyDisk(
  map: OutageMap,
  now: number,
  lastSyncedAt = 0
): void {
  if (map.size > 0 || lastSyncedAt > 0) return;
  try {
    const legacy = diskGet<[number, { startedAt: number; lastSeenAt: number }][]>(
      LEGACY_DISK_KEY
    );
    if (!Array.isArray(legacy)) return;
    for (const [groupId, entry] of legacy) {
      if (
        !map.has(groupId) &&
        isValidEntry(entry) &&
        now - entry.lastSeenAt < CONTINUOUS_DEVICE_WINDOW_MS
      ) {
        map.set(groupId, {
          startedAt: entry.startedAt,
          lastSeenAt: entry.lastSeenAt,
          source: "observed",
        });
      }
    }
  } catch {
    // ignore unreadable legacy file
  }
}

export interface SiteOutageObservation {
  groupId: number;
  totalCount: number;
  offlineCount: number;
  /** Oldest real device `lastOnline` (epoch ms), or 0 when unavailable (aggregate-only shared site). */
  derivedOldestOffline: number;
}

export interface ReconcileResult {
  /** Resolved `oldestOffline` (epoch ms) per currently-offline `groupId`. */
  resolved: Map<number, number>;
  /** Group IDs cleared (confirmed recovered or garbage-collected). */
  removedGroupIds: number[];
  /** True when the map changed and should be persisted. */
  dirty: boolean;
}

/**
 * Pure reconciliation of observed site statuses against persisted outage starts.
 *
 * - Sites with `totalCount <= 0` are ignored (transient empty response never
 *   clears an active outage).
 * - Sites confirmed online (`totalCount > 0 && offlineCount <= 0`) close the
 *   outage and remove the entry so a future outage starts fresh.
 * - Sites with real device timestamps (`derivedOldestOffline > 0`) use Ruijie's
 *   exact `lastOnline` (keeping an earlier start only during continuous <24h
 *   observation so a single rebooted device doesn't shrink ongoing downtime).
 * - Aggregate-only received sites (`derivedOldestOffline === 0`) ALWAYS keep
 *   their persisted `startedAt` across restarts, overnight gaps, and weekends
 *   until Ruijie actually reports `offlineCount === 0`.
 */
export function reconcileOutageStarts(
  map: OutageMap,
  sites: SiteOutageObservation[],
  observedAt: number,
  opts?: { skipGc?: boolean }
): ReconcileResult {
  const resolved = new Map<number, number>();
  const removedGroupIds: number[] = [];
  const seenGroupIds = new Set<number>();
  let dirty = false;

  for (const site of sites) {
    if (site.totalCount <= 0) continue;
    seenGroupIds.add(site.groupId);

    if (site.offlineCount <= 0) {
      if (map.delete(site.groupId)) {
        removedGroupIds.push(site.groupId);
        dirty = true;
      }
      continue;
    }

    const existing = map.get(site.groupId);
    const derived = site.derivedOldestOffline;

    if (derived > 0) {
      const changed =
        !existing ||
        existing.source !== "device" ||
        Math.abs(existing.startedAt - derived) > 1000 ||
        observedAt - existing.lastSeenAt >= 15 * 60_000;
      map.set(site.groupId, {
        startedAt: derived,
        lastSeenAt: changed ? observedAt : existing.lastSeenAt,
        source: "device",
      });
      resolved.set(site.groupId, derived);
      if (changed) dirty = true;
    } else {
      const startedAt =
        existing && existing.startedAt > 0 ? existing.startedAt : observedAt;
      const source: OutageSource = existing ? existing.source : "observed";
      const changed =
        !existing ||
        existing.startedAt <= 0 ||
        observedAt - existing.lastSeenAt >= 15 * 60_000;
      map.set(site.groupId, {
        startedAt,
        lastSeenAt: changed ? observedAt : existing.lastSeenAt,
        source,
      });
      resolved.set(site.groupId, startedAt);
      if (changed) dirty = true;
    }
  }

  // Garbage-collect entries for groups no longer monitored at all for >30 days.
  if (!opts?.skipGc) {
    for (const [groupId, entry] of map) {
      if (
        !seenGroupIds.has(groupId) &&
        observedAt - entry.lastSeenAt > UNMONITORED_GC_MS
      ) {
        map.delete(groupId);
        removedGroupIds.push(groupId);
        dirty = true;
      }
    }
  }

  return { resolved, removedGroupIds, dirty };
}
