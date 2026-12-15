import { cacheClear, cacheGet, cacheSet } from "@/lib/cache";
import {
  decryptCartrackSecret,
  encryptCartrackSecret,
} from "@/lib/cartrack-crypto";
import { diskDelete, diskGet, diskSet } from "@/lib/disk-cache";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  makeDefaultCartrackConfig,
  normalizeCartrackConfig,
  type CartrackConfig,
} from "@/lib/cartrack-types";

const TABLE = "cartrack_settings";
const FALLBACK_TABLE = "geo_cache";

/** Keep config cached in memory for 5 minutes to avoid Supabase reads during polling. */
const CONFIG_MEMORY_TTL_MS = 5 * 60 * 1000;

function memKey(userId: string): string {
  return `cartrack-config:v1:${userId}`;
}

function fallbackKey(userId: string): string {
  return `cartrack-config:v1:${userId}`;
}

function isMissingTableError(
  error: { code?: string; message?: string } | null
): boolean {
  if (!error) return false;
  if (error.code === "PGRST205" || error.code === "42P01") return true;
  const msg = (error.message || "").toLowerCase();
  return msg.includes("could not find the table") || msg.includes("does not exist");
}

function withDecryptedPassword(raw: unknown): CartrackConfig {
  const cfg = normalizeCartrackConfig(raw);
  return {
    ...cfg,
    password: decryptCartrackSecret(cfg.password),
  };
}

function withEncryptedPassword(cfg: CartrackConfig): CartrackConfig {
  return {
    ...cfg,
    password: encryptCartrackSecret(cfg.password),
  };
}

/**
 * Load Cartrack settings for a user. Cached heavily in memory + encrypted on
 * disk so frequent Cartrack live-tracking requests generate near-zero Supabase
 * reads and zero plaintext secrets touch disk.
 */
export async function loadCartrackConfig(
  userId: string,
  options?: { force?: boolean }
): Promise<CartrackConfig> {
  if (!options?.force) {
    const cached = cacheGet<CartrackConfig>(memKey(userId));
    if (cached) return cached;

    const fromDisk = diskGet<CartrackConfig>(memKey(userId));
    if (fromDisk) {
      const decrypted = withDecryptedPassword(fromDisk);
      cacheSet(memKey(userId), decrypted, CONFIG_MEMORY_TTL_MS);
      return decrypted;
    }
  }

  const sb = getSupabaseServiceRole();
  const missingTableKey = "cartrack-settings:missing-table";
  const tableMissing = !options?.force && cacheGet<boolean>(missingTableKey) === true;

  let decrypted: CartrackConfig | null = null;
  let needsFallback = tableMissing;

  if (!tableMissing) {
    const { data, error } = await sb
      .from(TABLE)
      .select("config")
      .eq("user_id", userId)
      .maybeSingle();

    if (!error) {
      decrypted = withDecryptedPassword(data?.config);
    } else if (isMissingTableError(error)) {
      cacheSet(missingTableKey, true, 15 * 60_000);
      needsFallback = true;
    } else {
      console.warn("[cartrack-store] load error:", error.message);
      decrypted = makeDefaultCartrackConfig();
    }
  }

  if (needsFallback) {
    const { data: fb } = await sb
      .from(FALLBACK_TABLE)
      .select("value")
      .eq("key", fallbackKey(userId))
      .maybeSingle();
    decrypted = withDecryptedPassword(fb?.value);
  }

  if (!decrypted) {
    decrypted = makeDefaultCartrackConfig();
  }

  cacheSet(memKey(userId), decrypted, CONFIG_MEMORY_TTL_MS);
  diskSet(memKey(userId), withEncryptedPassword(decrypted));
  return decrypted;
}

/**
 * Save Cartrack settings only when the admin updates Settings (never during
 * real-time telemetry polling). Stores password encrypted at rest.
 */
export async function saveCartrackConfig(
  userId: string,
  nextRaw: CartrackConfig
): Promise<CartrackConfig> {
  const plainCfg = normalizeCartrackConfig({
    ...nextRaw,
    updatedAt: new Date().toISOString(),
  });
  const encryptedCfg = withEncryptedPassword(plainCfg);

  const sb = getSupabaseServiceRole();
  const { error } = await sb.from(TABLE).upsert(
    {
      user_id: userId,
      config: encryptedCfg,
      updated_at: plainCfg.updatedAt,
    },
    { onConflict: "user_id" }
  );

  if (error) {
    if (!isMissingTableError(error)) {
      throw new Error(`Failed to save Cartrack settings: ${error.message}`);
    }
    const { error: fbErr } = await sb.from(FALLBACK_TABLE).upsert(
      {
        key: fallbackKey(userId),
        value: encryptedCfg,
        stored_at: plainCfg.updatedAt,
      },
      { onConflict: "key" }
    );
    if (fbErr) {
      throw new Error(`Failed to save Cartrack settings: ${fbErr.message}`);
    }
  }

  cacheSet(memKey(userId), plainCfg, CONFIG_MEMORY_TTL_MS);
  diskSet(memKey(userId), encryptedCfg);
  // Invalidate cached live payload so customization/thresholds apply right away.
  cacheClear(`cartrack-live:v1:${userId}`);
  return plainCfg;
}

export function clearCartrackConfigCache(userId: string): void {
  cacheClear(memKey(userId));
  cacheClear(`cartrack-live:v1:${userId}`);
  diskDelete(memKey(userId));
}
