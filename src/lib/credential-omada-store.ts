import { cacheClear, cacheGet, cacheSet } from "@/lib/cache";
import { diskGet, diskSet } from "@/lib/disk-cache";
import { getSupabaseServiceRole } from "@/lib/supabase";

export const DEFAULT_OMADA_BASE_URL =
  "https://aps1-omada-northbound.tplinkcloud.com";

export const OMADA_REGIONAL_PRESETS: Array<{
  id: string;
  label: string;
  url: string;
}> = [
  {
    id: "aps1",
    label: "Asia-Pacific (aps1)",
    url: "https://aps1-omada-northbound.tplinkcloud.com",
  },
  {
    id: "use1",
    label: "North America (use1)",
    url: "https://use1-omada-northbound.tplinkcloud.com",
  },
  {
    id: "euw1",
    label: "Europe (euw1)",
    url: "https://euw1-omada-northbound.tplinkcloud.com",
  },
];

export interface OmadaCachedSite {
  groupId: number;
  siteId: string;
  omadacId: string;
  name: string;
  orgName?: string;
  region?: string;
  latitude?: number;
  longitude?: number;
}

export interface OmadaCredentialConfig {
  credentialId: string;
  userId: string;
  omadaClientId: string;
  omadaClientSecret: string;
  omadaBaseUrl: string;
  omadaOmadacId: string | null;
  selectedOmadaSiteIds: string[] | null;
}

const MEMORY_TTL_MS = 5 * 60_000;
const SITES_MEMORY_TTL_MS = 10 * 60_000;

function credKey(credentialId: string): string {
  return `omada-cred:v1:${credentialId}`;
}

function sitesKey(credentialId: string): string {
  return `omada-sites:v1:${credentialId}`;
}

function isMissingColumnError(
  error: { code?: string; message?: string } | null | undefined
): boolean {
  if (!error) return false;
  if (error.code === "42703" || error.code === "PGRST204") return true;
  const msg = (error.message || "").toLowerCase();
  return (
    msg.includes("omada_") ||
    (msg.includes("column") && msg.includes("does not exist")) ||
    msg.includes("could not find the")
  );
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host === "::" ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd")
  ) {
    return true;
  }

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/**
 * Validates and normalizes an Omada Northbound base URL / serverHost.
 * Only HTTPS public hosts are permitted (rejects loopback, link-local, RFC1918).
 */
export function validateOmadaBaseUrl(raw?: string | null): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return DEFAULT_OMADA_BASE_URL;

  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Invalid Omada Base URL format.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Omada Base URL must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Omada Base URL must not contain embedded credentials.");
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error(
      "Omada Base URL cannot point to localhost or private network addresses."
    );
  }

  return parsed.origin;
}

export function normalizeOmadaSiteIdList(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  const cleaned = Array.from(
    new Set(
      raw
        .map((v) => String(v ?? "").trim())
        .filter((v) => v.length > 0 && v.length <= 160)
    )
  );
  return cleaned;
}

function normalizeConfig(
  credentialId: string,
  userId: string,
  raw: Record<string, unknown> | null | undefined
): OmadaCredentialConfig | null {
  if (!raw) return null;
  const omadaClientId = String(
    raw.omada_client_id ?? raw.omadaClientId ?? ""
  ).trim();
  const omadaClientSecret = String(
    raw.omada_client_secret ?? raw.omadaClientSecret ?? ""
  ).trim();
  if (!omadaClientId && !omadaClientSecret) {
    return null;
  }
  let omadaBaseUrl = DEFAULT_OMADA_BASE_URL;
  try {
    omadaBaseUrl = validateOmadaBaseUrl(
      String(raw.omada_base_url ?? raw.omadaBaseUrl ?? "")
    );
  } catch {
    omadaBaseUrl = DEFAULT_OMADA_BASE_URL;
  }
  const omadacRaw = String(
    raw.omada_omadac_id ?? raw.omadaOmadacId ?? ""
  ).trim();
  const selectedOmadaSiteIds = normalizeOmadaSiteIdList(
    raw.selected_omada_site_ids ?? raw.selectedOmadaSiteIds
  );

  return {
    credentialId,
    userId,
    omadaClientId,
    omadaClientSecret,
    omadaBaseUrl,
    omadaOmadacId: omadacRaw || null,
    selectedOmadaSiteIds,
  };
}

export function clearOmadaCredentialCache(credentialId: string): void {
  cacheClear(credKey(credentialId));
  cacheClear(sitesKey(credentialId));
}

export async function loadOmadaCredentialMap(
  userId: string,
  credentialIds: string[]
): Promise<Map<string, OmadaCredentialConfig>> {
  const map = new Map<string, OmadaCredentialConfig>();
  if (credentialIds.length === 0) return map;

  const missingFromCache: string[] = [];
  for (const id of credentialIds) {
    const cached = cacheGet<OmadaCredentialConfig | null>(credKey(id));
    if (cached !== undefined) {
      if (cached) map.set(id, cached);
    } else {
      missingFromCache.push(id);
    }
  }
  if (missingFromCache.length === 0) return map;

  const sb = getSupabaseServiceRole();
  const { data, error } = await sb
    .from("api_credentials")
    .select(
      "id, omada_client_id, omada_client_secret, omada_base_url, omada_omadac_id, selected_omada_site_ids"
    )
    .eq("user_id", userId)
    .in("id", missingFromCache);

  if (!error && Array.isArray(data)) {
    const returnedIds = new Set<string>();
    for (const row of data) {
      const id = String((row as Record<string, unknown>).id || "");
      if (!id) continue;
      returnedIds.add(id);
      const norm = normalizeConfig(
        id,
        userId,
        row as Record<string, unknown>
      );
      if (norm) {
        map.set(id, norm);
        cacheSet(credKey(id), norm, MEMORY_TTL_MS);
        diskSet(credKey(id), norm);
      }
    }
    // Check fallback for rows where omada columns were null (or not returned)
    const needFallback = missingFromCache.filter((id) => !map.has(id));
    if (needFallback.length > 0) {
      const keys = needFallback.map(credKey);
      const { data: fbRows } = await sb
        .from("geo_cache")
        .select("key, value")
        .in("key", keys);
      const byKey = new Map<string, Record<string, unknown>>();
      for (const r of fbRows || []) {
        byKey.set(
          String((r as Record<string, unknown>).key),
          ((r as Record<string, unknown>).value || {}) as Record<
            string,
            unknown
          >
        );
      }
      for (const id of needFallback) {
        const fb = normalizeConfig(id, userId, byKey.get(credKey(id)));
        if (fb) {
          map.set(id, fb);
          cacheSet(credKey(id), fb, MEMORY_TTL_MS);
        } else if (returnedIds.has(id)) {
          cacheSet(credKey(id), null, MEMORY_TTL_MS);
        }
      }
    }
    return map;
  }

  // Fallback when migration_v16 columns are not yet present in api_credentials
  if (isMissingColumnError(error)) {
    const keys = missingFromCache.map(credKey);
    const { data: fbRows } = await sb
      .from("geo_cache")
      .select("key, value")
      .in("key", keys);
    const byKey = new Map<string, Record<string, unknown>>();
    for (const r of fbRows || []) {
      byKey.set(
        String((r as Record<string, unknown>).key),
        ((r as Record<string, unknown>).value || {}) as Record<string, unknown>
      );
    }
    for (const id of missingFromCache) {
      const raw = byKey.get(credKey(id)) ?? diskGet<Record<string, unknown>>(credKey(id));
      const fb = normalizeConfig(id, userId, raw);
      if (fb) {
        map.set(id, fb);
        cacheSet(credKey(id), fb, MEMORY_TTL_MS);
      } else {
        cacheSet(credKey(id), null, MEMORY_TTL_MS);
      }
    }
  }

  return map;
}

export async function saveOmadaCredentialConfig(
  config: Omit<OmadaCredentialConfig, "selectedOmadaSiteIds"> & {
    selectedOmadaSiteIds?: string[] | null;
  }
): Promise<void> {
  const validatedUrl = validateOmadaBaseUrl(config.omadaBaseUrl);
  const selectedIds = normalizeOmadaSiteIdList(config.selectedOmadaSiteIds);
  const full: OmadaCredentialConfig = {
    credentialId: config.credentialId,
    userId: config.userId,
    omadaClientId: config.omadaClientId.trim(),
    omadaClientSecret: config.omadaClientSecret.trim(),
    omadaBaseUrl: validatedUrl,
    omadaOmadacId: config.omadaOmadacId?.trim() || null,
    selectedOmadaSiteIds: selectedIds,
  };

  const sb = getSupabaseServiceRole();
  const { error } = await sb
    .from("api_credentials")
    .update({
      omada_client_id: full.omadaClientId || null,
      omada_client_secret: full.omadaClientSecret || null,
      omada_base_url: full.omadaClientId ? full.omadaBaseUrl : null,
      omada_omadac_id: full.omadaOmadacId,
      selected_omada_site_ids: full.selectedOmadaSiteIds,
      updated_at: new Date().toISOString(),
    })
    .eq("id", full.credentialId)
    .eq("user_id", full.userId);

  if (error && !isMissingColumnError(error)) {
    throw new Error(`Failed to save Omada credentials: ${error.message}`);
  }

  // Always mirror in geo_cache when columns aren't migrated yet (or clear when emptied)
  if (!full.omadaClientId && !full.omadaClientSecret) {
    await sb.from("geo_cache").delete().eq("key", credKey(full.credentialId));
    cacheSet(credKey(full.credentialId), null, MEMORY_TTL_MS);
    diskSet(credKey(full.credentialId), null);
    return;
  }

  if (isMissingColumnError(error)) {
    const { error: fbErr } = await sb.from("geo_cache").upsert(
      {
        key: credKey(full.credentialId),
        value: {
          omada_client_id: full.omadaClientId,
          omada_client_secret: full.omadaClientSecret,
          omada_base_url: full.omadaBaseUrl,
          omada_omadac_id: full.omadaOmadacId,
          selected_omada_site_ids: full.selectedOmadaSiteIds,
        },
        stored_at: new Date().toISOString(),
      },
      { onConflict: "key" }
    );
    if (fbErr) {
      throw new Error(`Failed to store Omada credentials: ${fbErr.message}`);
    }
  } else {
    // Keep fallback clean if DB columns succeeded
    await sb.from("geo_cache").delete().eq("key", credKey(full.credentialId));
  }

  cacheSet(credKey(full.credentialId), full, MEMORY_TTL_MS);
  diskSet(credKey(full.credentialId), full);
}

export async function saveOmadaSelectedSites(
  userId: string,
  credentialId: string,
  selectedSiteIds: string[] | null
): Promise<void> {
  const normalized = normalizeOmadaSiteIdList(selectedSiteIds);
  const sb = getSupabaseServiceRole();
  const { error } = await sb
    .from("api_credentials")
    .update({
      selected_omada_site_ids: normalized,
      updated_at: new Date().toISOString(),
    })
    .eq("id", credentialId)
    .eq("user_id", userId);

  if (error && !isMissingColumnError(error)) {
    throw new Error(`Failed to update Omada site selection: ${error.message}`);
  }

  const existing = (await loadOmadaCredentialMap(userId, [credentialId])).get(
    credentialId
  );
  if (existing) {
    const updated: OmadaCredentialConfig = {
      ...existing,
      selectedOmadaSiteIds: normalized,
    };
    cacheSet(credKey(credentialId), updated, MEMORY_TTL_MS);
    diskSet(credKey(credentialId), updated);

    if (isMissingColumnError(error)) {
      await sb.from("geo_cache").upsert(
        {
          key: credKey(credentialId),
          value: {
            omada_client_id: updated.omadaClientId,
            omada_client_secret: updated.omadaClientSecret,
            omada_base_url: updated.omadaBaseUrl,
            omada_omadac_id: updated.omadaOmadacId,
            selected_omada_site_ids: normalized,
          },
          stored_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
    }
  }
}

export async function saveOmadaSitesCache(
  credentialId: string,
  sites: OmadaCachedSite[]
): Promise<void> {
  cacheSet(sitesKey(credentialId), sites, SITES_MEMORY_TTL_MS);
  diskSet(sitesKey(credentialId), sites);
  try {
    const sb = getSupabaseServiceRole();
    await sb.from("geo_cache").upsert(
      {
        key: sitesKey(credentialId),
        value: { sites },
        stored_at: new Date().toISOString(),
      },
      { onConflict: "key" }
    );
  } catch {
    // Non-fatal cache write failure
  }
}

export async function loadOmadaSitesCache(
  credentialIds: string[]
): Promise<Map<string, OmadaCachedSite[]>> {
  const result = new Map<string, OmadaCachedSite[]>();
  if (credentialIds.length === 0) return result;

  const missing: string[] = [];
  for (const id of credentialIds) {
    const mem = cacheGet<OmadaCachedSite[]>(sitesKey(id));
    if (mem) {
      result.set(id, mem);
      continue;
    }
    const disk = diskGet<OmadaCachedSite[]>(sitesKey(id));
    if (Array.isArray(disk)) {
      cacheSet(sitesKey(id), disk, SITES_MEMORY_TTL_MS);
      result.set(id, disk);
      continue;
    }
    missing.push(id);
  }
  if (missing.length === 0) return result;

  try {
    const sb = getSupabaseServiceRole();
    const { data } = await sb
      .from("geo_cache")
      .select("key, value")
      .in("key", missing.map(sitesKey));
    const byKey = new Map<string, unknown>();
    for (const row of data || []) {
      byKey.set(
        String((row as Record<string, unknown>).key),
        (row as Record<string, unknown>).value
      );
    }
    for (const id of missing) {
      const val = byKey.get(sitesKey(id)) as
        | { sites?: OmadaCachedSite[] }
        | undefined;
      if (Array.isArray(val?.sites)) {
        cacheSet(sitesKey(id), val.sites, SITES_MEMORY_TTL_MS);
        diskSet(sitesKey(id), val.sites);
        result.set(id, val.sites);
      }
    }
  } catch {
    // Ignore read failure
  }
  return result;
}
