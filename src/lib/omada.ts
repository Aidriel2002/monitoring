import { createHash } from "crypto";
import { cacheClear, cacheFetch, cacheGet, cacheSet } from "@/lib/cache";
import {
  DEFAULT_OMADA_BASE_URL,
  OmadaCachedSite,
  saveOmadaSitesCache,
  validateOmadaBaseUrl,
} from "@/lib/credential-omada-store";
import { normalizeEpochMs } from "@/lib/timestamp";
import type { RuijieDevice, RuijieProject } from "@/lib/ruijie";

const STATUS_INTERVAL_MS = 10 * 60_000;
const SITES_TTL_MS = 30 * 60_000;
const TOKEN_TTL_MS = 90 * 60_000;
const REQUEST_TIMEOUT_MS = 12_000;
const SITE_CONCURRENCY = 5;

export interface OmadaCredentials {
  clientId: string;
  clientSecret: string;
  baseUrl?: string;
  omadacId?: string | null;
  credentialId?: string;
}

interface OmadaTokenPair {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface OmadaApiEnvelope<T> {
  errorCode: number;
  msg?: string;
  result?: T;
}

interface OmadaOrgRow {
  omadacId?: string;
  id?: string;
  name?: string;
  online?: boolean;
  serverHost?: string;
}

interface OmadaSiteRow {
  siteId?: string;
  id?: string;
  name?: string;
  region?: string;
  type?: number | string;
  latitude?: number;
  longitude?: number;
}

interface OmadaDeviceRow {
  mac?: string;
  name?: string;
  model?: string;
  modelVersion?: string;
  type?: string;
  sn?: string;
  ip?: string;
  status?: number;
  statusCategory?: number;
  lastSeen?: number;
  offlineTime?: number;
  lastOnline?: number;
  uptimeLong?: number;
  firmwareVersion?: string;
  clientNum?: number;
}

export interface OmadaSiteMeta {
  omadacId: string;
  orgName: string;
  serverHost: string;
  siteId: string;
  siteKey: string;
  groupId: number;
  name: string;
  region: string;
  latitude?: number;
  longitude?: number;
}

export interface OmadaSiteInventory {
  site: OmadaSiteMeta;
  project: RuijieProject;
  devices: RuijieDevice[];
  offlineReason?: string;
}

function credCacheKey(creds: OmadaCredentials): string {
  const base = creds.baseUrl || DEFAULT_OMADA_BASE_URL;
  return (
    creds.credentialId ||
    createHash("sha256")
      .update(`${creds.clientId}:${base}:${creds.omadacId || ""}`)
      .digest("hex")
      .slice(0, 16)
  );
}

/**
 * Produces a deterministic 40-bit positive numeric ID (>= 1,000,000,000,000)
 * for an Omada `(omadacId, siteId)` pair so Omada sites fit cleanly into
 * numeric `groupId` fields and PostgreSQL `outage_starts.group_id` BIGINT
 * without colliding with Ruijie site IDs.
 */
export function omadaSiteNumericId(omadacId: string, siteId: string): number {
  const digest = createHash("sha256")
    .update(`omada:${omadacId}:${siteId}`)
    .digest("hex")
    .slice(0, 10);
  const offset = parseInt(digest, 16) % 1_000_000_000_000;
  return 1_000_000_000_000 + offset;
}

export function omadaSiteKey(omadacId: string, siteId: string): string {
  return `${omadacId}:${siteId}`;
}

export function matchesSelectedOmadaSite(
  selectedIds: string[] | null | undefined,
  site: Pick<OmadaSiteMeta, "omadacId" | "siteId" | "siteKey" | "groupId">
): boolean {
  if (!selectedIds) return true;
  if (selectedIds.length === 0) return false;
  const set = new Set(selectedIds.map((s) => s.trim()));
  return (
    set.has(site.siteKey) ||
    set.has(site.siteId) ||
    set.has(String(site.groupId))
  );
}

export function invalidateOmadaDeviceStatus(creds: OmadaCredentials): void {
  const id = credCacheKey(creds);
  cacheClear(`omada:devs:${id}:`);
}

export function invalidateOmadaCredentialCaches(creds: OmadaCredentials): void {
  const id = credCacheKey(creds);
  cacheClear(`omada:tok:${id}`);
  cacheClear(`omada:orgs:${id}`);
  cacheClear(`omada:sites:${id}`);
  cacheClear(`omada:devs:${id}:`);
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit
): Promise<{ status: number; body: OmadaApiEnvelope<T> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      cache: "no-store",
    });
    const text = await res.text();
    let parsed: OmadaApiEnvelope<T>;
    try {
      parsed = JSON.parse(text) as OmadaApiEnvelope<T>;
    } catch {
      throw new Error(
        `Omada HTTP ${res.status}: non-JSON response (${text.slice(0, 160)})`
      );
    }
    return { status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

async function requestFreshTokens(
  baseUrl: string,
  creds: OmadaCredentials
): Promise<OmadaTokenPair> {
  const url = `${baseUrl}/authorize/account/token?type=get_tokens`;
  const { body } = await fetchJsonWithTimeout<{
    accessToken?: string;
    refreshToken?: string;
    expiresIn?: number;
  }>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
    }),
  });

  if (body.errorCode !== 0 || !body.result?.accessToken) {
    throw new Error(
      `Omada auth failed (code ${body.errorCode ?? "?"}): ${body.msg || "Invalid Client ID / Client Secret"}`
    );
  }

  const expiresInMs =
    typeof body.result.expiresIn === "number" && body.result.expiresIn > 60
      ? Math.min(body.result.expiresIn * 1000, TOKEN_TTL_MS) - 30_000
      : TOKEN_TTL_MS;

  return {
    accessToken: body.result.accessToken,
    refreshToken: body.result.refreshToken || "",
    expiresAt: Date.now() + expiresInMs,
  };
}

async function refreshAccessToken(
  baseUrl: string,
  creds: OmadaCredentials,
  refreshToken: string
): Promise<OmadaTokenPair | null> {
  if (!refreshToken) return null;
  try {
    const url = `${baseUrl}/authorize/account/token?type=refresh&refresh_token=${encodeURIComponent(
      refreshToken
    )}`;
    const { body } = await fetchJsonWithTimeout<{
      accessToken?: string;
      refreshToken?: string;
      expiresIn?: number;
    }>(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
      }),
    });
    if (body.errorCode === 0 && body.result?.accessToken) {
      return {
        accessToken: body.result.accessToken,
        refreshToken: body.result.refreshToken || refreshToken,
        expiresAt: Date.now() + TOKEN_TTL_MS,
      };
    }
  } catch {
    // Fall back to get_tokens
  }
  return null;
}

async function getAccessToken(
  creds: OmadaCredentials,
  forceRefresh = false
): Promise<string> {
  const baseUrl = validateOmadaBaseUrl(creds.baseUrl);
  const id = credCacheKey(creds);
  const key = `omada:tok:${id}`;

  if (!forceRefresh) {
    const cached = cacheGet<OmadaTokenPair>(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.accessToken;
    }
    if (cached?.refreshToken) {
      const refreshed = await refreshAccessToken(
        baseUrl,
        creds,
        cached.refreshToken
      );
      if (refreshed) {
        cacheSet(key, refreshed, TOKEN_TTL_MS);
        return refreshed.accessToken;
      }
    }
  }

  const pair = await requestFreshTokens(baseUrl, creds);
  cacheSet(key, pair, TOKEN_TTL_MS);
  return pair.accessToken;
}

function isTokenError(status: number, errorCode: number | undefined): boolean {
  if (status === 401) return true;
  // Omada Northbound OpenAPI token error codes (-44112 / -44101 / -1007 / -44106)
  return (
    errorCode === -44112 ||
    errorCode === -44101 ||
    errorCode === -44106 ||
    errorCode === -1007
  );
}

async function omadaGet<T>(
  creds: OmadaCredentials,
  fullUrl: string
): Promise<T> {
  let token = await getAccessToken(creds, false);
  let { status, body } = await fetchJsonWithTimeout<T>(fullUrl, {
    method: "GET",
    headers: {
      Authorization: `AccessToken=${token}`,
    },
  });

  if (isTokenError(status, body.errorCode)) {
    token = await getAccessToken(creds, true);
    ({ status, body } = await fetchJsonWithTimeout<T>(fullUrl, {
      method: "GET",
      headers: {
        Authorization: `AccessToken=${token}`,
      },
    }));
  }

  if (body.errorCode !== 0 || body.result === undefined) {
    throw new Error(
      `Omada API error (${body.errorCode ?? status}): ${body.msg || "Request failed"}`
    );
  }
  return body.result;
}

interface PagedResult<T> {
  totalRows?: number;
  currentPage?: number;
  currentSize?: number;
  data?: T[];
}

async function fetchOrganizations(creds: OmadaCredentials): Promise<OmadaOrgRow[]> {
  const baseUrl = validateOmadaBaseUrl(creds.baseUrl);
  const all: OmadaOrgRow[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await omadaGet<PagedResult<OmadaOrgRow>>(
      creds,
      `${baseUrl}/v1/organizations?page=${page}&pageSize=100`
    );
    const rows = Array.isArray(res.data) ? res.data : [];
    all.push(...rows);
    const total = Number(res.totalRows || rows.length);
    if (rows.length < 100 || all.length >= total) break;
  }
  return all;
}

export async function getOmadaSites(
  creds: OmadaCredentials,
  options?: { force?: boolean }
): Promise<OmadaSiteMeta[]> {
  const id = credCacheKey(creds);
  const cacheKey = `omada:sites:${id}`;

  const loader = async (): Promise<OmadaSiteMeta[]> => {
    const fallbackHost = validateOmadaBaseUrl(creds.baseUrl);
    const orgs = await fetchOrganizations(creds);
    const wantedOmadac = (creds.omadacId || "").trim();

    const matchedOrgs = wantedOmadac
      ? orgs.filter((o) => (o.omadacId || o.id || "").trim() === wantedOmadac)
      : orgs;

    if (wantedOmadac && matchedOrgs.length === 0) {
      throw new Error(
        `Omada controller "${wantedOmadac}" was not found under these client credentials.`
      );
    }

    const sites: OmadaSiteMeta[] = [];
    for (const org of matchedOrgs) {
      const omadacId = String(org.omadacId || org.id || "").trim();
      if (!omadacId) continue;
      let serverHost = fallbackHost;
      if (org.serverHost) {
        serverHost = validateOmadaBaseUrl(org.serverHost);
      }

      const orgSites: OmadaSiteRow[] = [];
      for (let page = 1; page <= 20; page++) {
        const res = await omadaGet<PagedResult<OmadaSiteRow>>(
          creds,
          `${serverHost}/openapi/v1/${encodeURIComponent(
            omadacId
          )}/sites?page=${page}&pageSize=100`
        );
        const rows = Array.isArray(res.data) ? res.data : [];
        orgSites.push(...rows);
        const total = Number(res.totalRows || rows.length);
        if (rows.length < 100 || orgSites.length >= total) break;
      }

      for (const s of orgSites) {
        const siteId = String(s.siteId || s.id || "").trim();
        if (!siteId) continue;
        const name = String(s.name || siteId).trim();
        const groupId = omadaSiteNumericId(omadacId, siteId);
        sites.push({
          omadacId,
          orgName: String(org.name || omadacId).trim(),
          serverHost,
          siteId,
          siteKey: omadaSiteKey(omadacId, siteId),
          groupId,
          name,
          region: String(s.region || "").trim(),
          latitude:
            typeof s.latitude === "number" && Number.isFinite(s.latitude) && s.latitude !== 0
              ? s.latitude
              : undefined,
          longitude:
            typeof s.longitude === "number" && Number.isFinite(s.longitude) && s.longitude !== 0
              ? s.longitude
              : undefined,
        });
      }
    }

    if (creds.credentialId && sites.length > 0) {
      const cachedRows: OmadaCachedSite[] = sites.map((s) => ({
        groupId: s.groupId,
        siteId: s.siteId,
        omadacId: s.omadacId,
        name: s.name,
        orgName: s.orgName,
        region: s.region,
        latitude: s.latitude,
        longitude: s.longitude,
      }));
      void saveOmadaSitesCache(creds.credentialId, cachedRows);
    }

    return sites;
  };

  if (options?.force) {
    const fresh = await loader();
    cacheSet(cacheKey, fresh, SITES_TTL_MS);
    return fresh;
  }

  return cacheFetch<OmadaSiteMeta[]>(cacheKey, SITES_TTL_MS, loader);
}

function mapOmadaStatusToOnlineStatus(status: unknown): "ON" | "OFF" {
  // Omada Device Status: 1 = Connected; 0 = Disconnected; 2 = Pending;
  // 3 = Heartbeat Missed; 4 = Isolated
  return Number(status) === 1 ? "ON" : "OFF";
}

function mapOmadaDeviceType(rawType: unknown): string {
  const t = String(rawType || "").toUpperCase();
  if (t.includes("AP")) return "AP";
  if (t.includes("SWITCH") || t.includes("SW")) return "SWITCH";
  if (t.includes("GATEWAY") || t.includes("GW") || t.includes("ROUTER")) {
    return "GATEWAY";
  }
  return t || "AP";
}

function mapOmadaDeviceToRuijieShape(
  d: OmadaDeviceRow,
  site: OmadaSiteMeta
): RuijieDevice {
  const onlineStatus = mapOmadaStatusToOnlineStatus(d.status);
  const rawLastSeen = normalizeEpochMs(
    d.lastSeen ?? d.offlineTime ?? d.lastOnline
  );
  const mac = String(d.mac || "").trim();
  const sn = String(d.sn || mac || `${site.siteId}-${d.name || "dev"}`).trim();
  const commonType = mapOmadaDeviceType(d.type);

  return {
    serialNumber: sn,
    productClass: String(d.model || d.modelVersion || "Omada").trim(),
    productType: commonType,
    commonType,
    onlineStatus,
    aliasName: String(d.name || d.model || sn).trim(),
    name: String(d.name || d.model || sn).trim(),
    localIp: String(d.ip || "").trim(),
    cpeIp: String(d.ip || "").trim(),
    mac,
    groupName: site.name,
    parentGroupName: site.orgName,
    buildingId: site.groupId,
    groupId: site.groupId,
    // For offline devices with no valid lastSeen timestamp, keep 0 so
    // reconcileOutageStarts tracks accurate outage duration from first detection.
    lastOnline: onlineStatus === "OFF" ? rawLastSeen : rawLastSeen || Date.now(),
    createTime: 0,
    staNums: Number(d.clientNum || 0),
    staActiveNums: Number(d.clientNum || 0),
    softwareVersion: String(d.firmwareVersion || "").trim(),
  };
}

async function fetchDevicesForSite(
  creds: OmadaCredentials,
  site: OmadaSiteMeta,
  force: boolean
): Promise<RuijieDevice[]> {
  const id = credCacheKey(creds);
  const key = `omada:devs:${id}:${site.omadacId}:${site.siteId}`;

  const loader = async (): Promise<RuijieDevice[]> => {
    const all: OmadaDeviceRow[] = [];
    for (let page = 1; page <= 20; page++) {
      const res = await omadaGet<PagedResult<OmadaDeviceRow>>(
        creds,
        `${site.serverHost}/openapi/v1/${encodeURIComponent(
          site.omadacId
        )}/sites/${encodeURIComponent(site.siteId)}/devices?page=${page}&pageSize=100`
      );
      const rows = Array.isArray(res.data) ? res.data : [];
      all.push(...rows);
      const total = Number(res.totalRows || rows.length);
      if (rows.length < 100 || all.length >= total) break;
    }
    return all.map((d) => mapOmadaDeviceToRuijieShape(d, site));
  };

  if (force) {
    const fresh = await loader();
    cacheSet(key, fresh, STATUS_INTERVAL_MS);
    return fresh;
  }

  return cacheFetch<RuijieDevice[]>(key, STATUS_INTERVAL_MS, loader);
}

export async function testOmadaConnection(creds: OmadaCredentials): Promise<{
  organizations: number;
  sites: OmadaSiteMeta[];
}> {
  invalidateOmadaCredentialCaches(creds);
  const orgs = await fetchOrganizations(creds);
  const sites = await getOmadaSites(creds, { force: true });
  return {
    organizations: orgs.length,
    sites,
  };
}

export async function getOmadaSitesWithDevices(
  creds: OmadaCredentials,
  options?: {
    selectedSiteIds?: string[] | null;
    force?: boolean;
  }
): Promise<OmadaSiteInventory[]> {
  const force = Boolean(options?.force);
  const allSites = await getOmadaSites(creds, { force });
  const targetSites = allSites.filter((s) =>
    matchesSelectedOmadaSite(options?.selectedSiteIds, s)
  );

  const results: OmadaSiteInventory[] = new Array(targetSites.length);
  let cursor = 0;

  const workers = Array.from(
    { length: Math.min(SITE_CONCURRENCY, Math.max(1, targetSites.length)) },
    async () => {
      while (cursor < targetSites.length) {
        const idx = cursor++;
        const site = targetSites[idx];
        let devices: RuijieDevice[] = [];
        let offlineReason: string | undefined;
        try {
          devices = await fetchDevicesForSite(creds, site, force);
        } catch (err) {
          offlineReason =
            err instanceof Error ? err.message : "Failed to fetch Omada devices";
        }

        results[idx] = {
          site,
          project: {
            groupId: site.groupId,
            name: site.name,
            type: "OMADA",
            description: site.orgName,
            businessType: "OMADA",
            latitude: site.latitude,
            longitude: site.longitude,
            province: site.region || undefined,
          },
          devices,
          offlineReason,
        };
      }
    }
  );

  await Promise.all(workers);
  return results;
}
