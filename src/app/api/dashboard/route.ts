import { NextResponse, after } from "next/server";
import type { User } from "@supabase/supabase-js";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  attachSignedSessionCookie,
  attachSignedSessionCookieForToken,
  isSecureRequest,
  requireAuthenticatedAccess,
  resolveUserAccessInfo,
} from "@/lib/auth-access";
import { cacheClear, cacheGet, cacheSet } from "@/lib/cache";
import { durableLoad, durableSave } from "@/lib/dashboard-cache";
import {
  loadOutageStarts,
  saveOutageStarts,
  seedOutageStartsFromPrev,
  seedOutageStartsFromLegacyDisk,
  reconcileOutageStarts,
} from "@/lib/outage-store";
import {
  getProjects,
  fetchProjectTree,
  getFleetDevices,
  getReceivedProjects,
  getWarnLogsForGroup,
  getGroupGeo,
  getRateLimitStatus,
  isRateLimitError,
  invalidateDeviceStatus,
  DEVICE_STATUS_INTERVAL_SECONDS,
  expandSelectionToLeaves,
  RuijieCredentials,
  RuijieProject,
  RuijieDevice,
  RuijieWarnLog,
  ProjectTreeNode,
} from "@/lib/ruijie";
import {
  reverseGeocodeProvince,
  geocodeSiteName,
  geoProvinceKey,
  geoSiteNameCacheKey,
  warmGeoCacheBatch,
  isValidGeoForSite,
  inferRegion10Province,
  fallbackRegion10Coords,
} from "@/lib/geo";
import { parseProjectsCache } from "@/lib/projects-cache";
import { broadcastDashboardUpdate } from "@/lib/realtime";
import { processTelegramInbox, sendOfflineReports } from "@/lib/notify";
import { normalizeEpochMs } from "@/lib/timestamp";
import { loadOmadaCredentialMap } from "@/lib/credential-omada-store";
import {
  getOmadaSitesWithDevices,
  invalidateOmadaDeviceStatus,
} from "@/lib/omada";

/**
 * Warn-log rows are reused between cycles while a group's offline count is
 * unchanged; this caps how stale a quiet group's device identities may get.
 */
const WARN_LOG_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Cross-build warn-log store (module scope — must outlive a single request).
 * Without it every rebuild re-queried every offline shared group
 * (~15-30 calls) even though nothing had changed.
 */
const warnLogsByGroup = new Map<
  number,
  { rows: RuijieWarnLog[]; fetchedAt: number; offlineCount: number }
>();

/** Oldest known outage start from real device rows (0 = no data). */
function oldestOfflineFromDevices(devices: RuijieDevice[]): number {
  const times = devices
    .filter((d) => d.onlineStatus !== "ON" && d.lastOnline > 0)
    .map((d) => d.lastOnline);
  if (times.length === 0) return 0;
  return Math.min(...times);
}

export interface RateLimitedCredential {
  id: string;
  name: string;
  retryInSeconds: number;
}

const CREDS_MEM_TTL_MS = 60_000;
const NOTIFY_CHECK_MEM_TTL_MS = 5 * 60_000;

async function refreshUserFromCookie(request: Request): Promise<{
  user: User;
  refreshedTokens: { accessToken: string; refreshToken: string };
} | null> {
  const cookieHeader = request.headers.get("cookie") || "";
  const cookies = Object.fromEntries(
    cookieHeader.split(";").map((c) => {
      const [key, ...val] = c.trim().split("=");
      return [key, val.join("=")];
    })
  );

  const refreshToken = cookies["sb-refresh-token"];
  if (!refreshToken) return null;
  const supabase = getSupabaseServiceRole();
  const { data, error } = await supabase.auth.refreshSession({
    refresh_token: refreshToken,
  });
  if (!error && data.session && data.user) {
    return {
      user: data.user,
      refreshedTokens: {
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
      },
    };
  }
  return null;
}

/** Attach renewed auth cookies (and signed access meta) to a response. */
function applyRefreshedAuth(
  response: NextResponse,
  refreshedTokens?: { accessToken: string; refreshToken: string },
  request?: Request,
  sessionMeta?: {
    user: User;
    access: Awaited<ReturnType<typeof resolveUserAccessInfo>>;
    needsSessionCookie?: boolean;
  }
): NextResponse {
  const secure = request
    ? isSecureRequest(request)
    : process.env.NODE_ENV === "production";

  if (refreshedTokens) {
    response.cookies.set("sb-access-token", refreshedTokens.accessToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });
    response.cookies.set("sb-refresh-token", refreshedTokens.refreshToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    });
    if (sessionMeta) {
      attachSignedSessionCookieForToken(
        response,
        refreshedTokens.accessToken,
        sessionMeta.user,
        sessionMeta.access,
        secure
      );
    }
    return response;
  }

  if (sessionMeta?.needsSessionCookie && request) {
    attachSignedSessionCookie(
      response,
      request,
      sessionMeta.user,
      sessionMeta.access
    );
  }
  return response;
}

export interface ProjectWithDevices extends RuijieProject {
  devices: RuijieDevice[];
  onlineCount: number;
  offlineCount: number;
  totalCount: number;
  credentialId?: string;
  /**
   * When this site went offline (epoch ms). Normally the oldest offline
   * device's `lastOnline`; for shared projects whose device history this
   * account cannot read, the first build that saw the outage.
   */
  oldestOffline?: number;
}

export type OfflineDevice = RuijieDevice & {
  credentialId?: string;
  credentialName?: string;
  /** Aggregate-only row for shared projects (no per-device API access) */
  detailsUnavailable?: boolean;
  offlineCount?: number;
  latitude?: number;
  longitude?: number;
  province?: string;
};

const OFFLINE_WARN_PATTERN =
  /offline|disconnect|unreachable|down|heart|timeout|loss/i;

function isOfflineWarnLog(log: RuijieWarnLog): boolean {
  return OFFLINE_WARN_PATTERN.test(
    `${log.warnTypeDesc || ""} ${log.warnLog || ""}`
  );
}

function warnLogsToDevices(
  logs: RuijieWarnLog[],
  groupId: number,
  offlineCount: number
): RuijieDevice[] {
  const groupLogs = logs.filter(
    (l) =>
      (l.groupId === groupId || l.buildId === groupId) &&
      l.warnEntityType === "DEVICE" &&
      l.sn
  );
  if (groupLogs.length === 0 || offlineCount <= 0) return [];

  // Prioritize active offline alarms (!isEliminate) ahead of eliminated ones,
  // and offline-specific messages ahead of unrelated device warnings, so an
  // unrelated cleared warning never overwrites the real outage timestamp.
  const rank = (log: RuijieWarnLog): number => {
    const offline = isOfflineWarnLog(log);
    if (!log.isEliminate && offline) return 4;
    if (!log.isEliminate) return 3;
    if (offline) return 2;
    return 1;
  };

  const bySn = new Map<
    string,
    { log: RuijieWarnLog; lastOnline: number; priority: number }
  >();
  for (const log of groupLogs) {
    const createMs = normalizeEpochMs(log.createTime);
    const eliminateMs = normalizeEpochMs(log.eliminateTime);
    const lastOnline = log.isEliminate
      ? eliminateMs || createMs
      : createMs;
    const priority = rank(log);
    const prev = bySn.get(log.sn);
    if (
      !prev ||
      priority > prev.priority ||
      (priority === prev.priority && lastOnline > prev.lastOnline)
    ) {
      bySn.set(log.sn, { log, lastOnline, priority });
    }
  }

  return [...bySn.values()]
    .sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return b.lastOnline - a.lastOnline;
    })
    .slice(0, offlineCount)
    .map(({ log, lastOnline }) => ({
      serialNumber: log.sn,
      productClass: log.productClass || "",
      productType: log.productType || "",
      commonType: "",
      onlineStatus: "OFF",
      aliasName: log.deviceName || "",
      name: log.deviceName || "",
      localIp: "",
      cpeIp: "",
      mac: "",
      groupName: log.buildName || "",
      parentGroupName: log.parentGroupName || "",
      buildingId: log.buildId,
      groupId: log.groupId,
      lastOnline,
      createTime: normalizeEpochMs(log.createTime),
      staNums: 0,
      staActiveNums: 0,
      softwareVersion: "",
    }));
}

/** Fallback real outage timestamp from building-level warn logs (0 = none). */
function warnLogBuildingTimestamp(
  logs: RuijieWarnLog[],
  groupId: number
): number {
  const buildingLogs = logs.filter(
    (l) =>
      (l.groupId === groupId || l.buildId === groupId) &&
      l.warnEntityType === "BUILDING"
  );
  if (buildingLogs.length === 0) return 0;
  const activeOffline = buildingLogs
    .filter((l) => !l.isEliminate && isOfflineWarnLog(l))
    .map((l) => normalizeEpochMs(l.createTime))
    .filter((t) => t > 0);
  if (activeOffline.length > 0) return Math.min(...activeOffline);

  const active = buildingLogs
    .filter((l) => !l.isEliminate)
    .map((l) => normalizeEpochMs(l.createTime))
    .filter((t) => t > 0);
  if (active.length > 0) return Math.min(...active);

  const eliminated = buildingLogs
    .filter((l) => l.isEliminate)
    .map((l) => normalizeEpochMs(l.eliminateTime))
    .filter((t) => t > 0);
  return eliminated.length > 0 ? Math.max(...eliminated) : 0;
}

/** Healthy payload matches the 10m status cycle; limited/degraded re-seat to 15s. */
const DASHBOARD_TTL_MS = DEVICE_STATUS_INTERVAL_SECONDS * 1000;
/** Degraded / rate-limited payloads wait 60s before re-trying to avoid hammering Supabase/APIs. */
const DEGRADED_TTL_MS = 60_000;
/**
 * How long a known-good payload may back a degraded rebuild (fleet/tree
 * failure) instead of blanking the dashboard. Bounded so genuinely-gone
 * data still disappears within a workday.
 */
const STALE_DASHBOARD_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/**
 * How long to wait for a rebuild before answering with stale/rebuilding.
 * With cached trees/geo and skipped empty warnlogs, a steady-state rebuild
 * takes ~5s — well within Netlify's 60s limit and the client's 45s timeout —
 * so both cold builds and 10m countdown syncs return live status inline.
 */
const FIRST_BUILD_WAIT_MS = 28_000;
/** Poll again this soon when the response was served stale / is rebuilding. */
const REVALIDATE_POLL_SECONDS = 20;

/**
 * One rebuild per user across concurrent polls — without this every tab and
 * every retry stacks its own full Ruijie rebuild (quota + duration multiply).
 * Entries carry a start time: a rebuild the host froze (Netlify can suspend
 * after() work mid-flight, leaving the promise unsettled forever) is abandoned
 * after REBUILD_ABANDON_MS so the next poll starts a fresh one instead of
 * re joining a dead promise and reporting `rebuilding` indefinitely.
 */
const REBUILD_ABANDON_MS = 60_000;
const activeRebuilds = new Map<
  string,
  { promise: Promise<DashboardPayload>; startedAt: number }
>();

/**
 * Build the payload, park it in the in-memory cache (short TTL when
 * degraded), persist the durable copy when it still has sites, and log the
 * duration — a missing durable row was the reason every cold start had to
 * redo the whole rebuild. Rejections are surfaced to the caller; a caller
 * that stops awaiting (timeout) must not turn that into an unhandled
 * rejection, and the rebuild must still finish for everyone else.
 */
async function runRebuild(
  userId: string,
  cacheKey: string,
  creds: CredentialRow[],
  opts: {
    forceGeo?: boolean;
    forceLiveStatus?: boolean;
    prev?: DashboardPayload;
    /** Previous durable payload (even if past UI stale cutoff) solely for outage-start seeding. */
    seedPrev?: DashboardPayload;
  }
): Promise<DashboardPayload> {
  const existing = activeRebuilds.get(cacheKey);
  if (existing && Date.now() - existing.startedAt < REBUILD_ABANDON_MS) {
    return existing.promise;
  }

  const startedAt = Date.now();
  const tracked = (async () => {
    const started = Date.now();
    const fresh = await buildDashboard(userId, creds, {
      forceGeo: opts.forceGeo,
      forceLiveStatus: opts.forceLiveStatus,
      prev: opts.prev,
      seedPrev: opts.seedPrev,
    });
    const healthy =
      !fresh.degraded && (fresh.rateLimitedCredentials || []).length === 0;
    cacheSet(cacheKey, fresh, healthy ? DASHBOARD_TTL_MS : DEGRADED_TTL_MS);
    // Any payload with sites is worth keeping: the durable copy is what lets
    // a cold instance answer instantly instead of timing out. Sites of a
    // credential that is currently rate-limited are filtered on read anyway.
    if (Array.isArray(fresh.projects) && fresh.projects.length > 0) {
      await durableSave(userId, fresh);
      // Fresh geocoded provinces/sites — drop the contacts picker cache so
      // the Add Contact form picks them up without waiting out its TTL.
      cacheClear(`contacts:v1:${userId}`);
    }
    console.log(
      `[dashboard] rebuild ${Date.now() - started}ms sites=${fresh.projects.length}` +
        ` healthy=${healthy} degraded=${fresh.degraded}`
    );
    return fresh;
  })().finally(() => {
    // Only clear if this rebuild is still the active one — an abandoned
    // rebuild that settles late must not delete its replacement's entry.
    const cur = activeRebuilds.get(cacheKey);
    if (cur && cur.startedAt === startedAt) activeRebuilds.delete(cacheKey);
  });

  activeRebuilds.set(cacheKey, { promise: tracked, startedAt });
  tracked.catch(() => undefined);
  return tracked;
}

/** `value`, or null when `promise` did not settle within `ms`. */
async function orTimeout<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function filterDashboardPayload(
  payload: DashboardPayload,
  allowedProjectSet: Set<number> | null
): DashboardPayload {
  if (!allowedProjectSet) return payload;
  return {
    ...payload,
    projects: payload.projects.filter((p) => allowedProjectSet.has(p.groupId)),
    offlineSites: payload.offlineSites.filter((s) =>
      allowedProjectSet.has(s.groupId)
    ),
    offlineDevices: payload.offlineDevices.filter((d) =>
      allowedProjectSet.has(d.groupId)
    ),
    rateLimitedCredentials: [],
  };
}

export async function GET(request: Request) {
  // Kept outside the try so a failure below can still answer with the last
  // durable payload instead of a bare 500.
  let userId: string | null = null;
  let creds: CredentialRow[] | null = null;
  let refreshedTokens: { accessToken: string; refreshToken: string } | undefined;
  let sessionMeta:
    | {
        user: User;
        access: Awaited<ReturnType<typeof resolveUserAccessInfo>>;
        needsSessionCookie?: boolean;
      }
    | undefined;
  let allowedProjectSet: Set<number> | null = null;
  let accessMeta:
    | {
        role: string;
        accountName: string | null;
        email: string;
        allowedProjectCount: number | null;
      }
    | undefined;
  try {
    let user: User;
    let access: Awaited<ReturnType<typeof resolveUserAccessInfo>>;
    let needsSessionCookie = false;

    const auth = await requireAuthenticatedAccess(request);
    if (auth.ok) {
      user = auth.user;
      access = auth.access;
      needsSessionCookie = Boolean(auth.needsSessionCookie);
    } else if (auth.response.status === 401) {
      const refreshed = await refreshUserFromCookie(request);
      if (!refreshed) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
      user = refreshed.user;
      refreshedTokens = refreshed.refreshedTokens;
      access = await resolveUserAccessInfo(user);
      needsSessionCookie = true;
    } else {
      return auth.response;
    }

    sessionMeta = { user, access, needsSessionCookie };

    if (access.role === "branch") {
      return NextResponse.json(
        { error: "Forbidden: monitoring access required" },
        { status: 403 }
      );
    }
    if (!access.isActive) {
      return NextResponse.json(
        { error: "This monitoring account has been deactivated by an administrator." },
        { status: 403 }
      );
    }
    const isViewer = access.role === "monitoring";
    const ownerAdminId = access.adminUserId;
    allowedProjectSet = isViewer ? new Set(access.allowedProjectIds) : null;
    userId = ownerAdminId;

    accessMeta = {
      role: access.role,
      accountName: access.branchName,
      email: user.email || "",
      allowedProjectCount: isViewer ? access.allowedProjectIds.length : null,
    };

    const credsCacheKey = `active-creds:v1:${ownerAdminId}`;
    let credRows = cacheGet<CredentialRow[]>(credsCacheKey);
    if (!credRows) {
      const supabase = getSupabaseServiceRole();
      const { data: credsData, error: credsError } = await supabase
        .from("api_credentials")
        .select(
          "id, name, app_id, secret, bootstrap_token, base_url, selected_group_ids, selected_received_group_ids"
        )
        .eq("user_id", ownerAdminId)
        .eq("is_active", true);

      if (credsError) {
        return NextResponse.json({ error: credsError.message }, { status: 500 });
      }
      credRows = (credsData || []) as unknown as CredentialRow[];
      cacheSet(credsCacheKey, credRows, CREDS_MEM_TTL_MS);
    }
    creds = credRows;

    if (credRows.length === 0) {
      return applyRefreshedAuth(
        NextResponse.json({
          projects: [],
          offlineDevices: [],
          offlineSites: [],
          rateLimitedCredentials: [],
          statusIntervalSeconds: DEVICE_STATUS_INTERVAL_SECONDS,
          nextUpdateInSeconds: DEVICE_STATUS_INTERVAL_SECONDS,
          access: accessMeta,
        }),
        refreshedTokens,
        request,
        sessionMeta
      );
    }

    const cacheKey = `dashboard:${ownerAdminId}`;
    // Every credential in this account shares one Ruijie quota (same bootstrap
    // key, same source IP): once one of them returns code 44, calling the
    // others only earns code 44 for them too — which is how all of them ended
    // up flagged at once. While a cooldown is active, hold the rebuild: the
    // last payload keeps every other credential's projects on screen and only
    // the credential that actually hit the limit is reported.
    const coolingCred = credRows.some(
      (cred) =>
        Boolean(cred.app_id?.trim() && cred.secret?.trim()) &&
        getRateLimitStatus(toRuijieCreds(cred)).limited
    );
    const searchParams = new URL(request.url).searchParams;
    // Refresh button: reset the status window and rebuild immediately.
    // Auto countdown (`?sync=auto`): also forces a live status check once
    // the status window is actually due, instead of serving a slightly-offset cache.
    const forceStatus =
      !isViewer && searchParams.get("refresh") === "status" && !coolingCred;
    const autoSync =
      searchParams.get("sync") === "auto" && !coolingCred;

    const invalidateAllProviders = async () => {
      const omadaForInvalidation = await loadOmadaCredentialMap(
        ownerAdminId,
        credRows.map((c) => c.id)
      );
      for (const cred of credRows) {
        if (cred.app_id?.trim() && cred.secret?.trim()) {
          invalidateDeviceStatus(toRuijieCreds(cred));
        }
        const omada = omadaForInvalidation.get(cred.id);
        if (omada) {
          invalidateOmadaDeviceStatus({
            clientId: omada.omadaClientId,
            clientSecret: omada.omadaClientSecret,
            baseUrl: omada.omadaBaseUrl,
            omadacId: omada.omadaOmadacId,
            credentialId: cred.id,
          });
        }
      }
    };

    const cached = cacheGet<DashboardPayload>(cacheKey);
    if (
      cached &&
      !coolingCred &&
      !credentialSetMatches(cached.credentialIds, credRows)
    ) {
      cacheClear(cacheKey);
    }
    if (forceStatus) {
      await invalidateAllProviders();
      cacheClear(cacheKey);
    }
    const mem = cacheGet<DashboardPayload>(cacheKey);

    const ageOf = (p: DashboardPayload) =>
      typeof p.builtAt === "number" ? Date.now() - p.builtAt : Infinity;

    const memNeedsCheck =
      !mem ||
      forceStatus ||
      ageOf(mem) >= DASHBOARD_TTL_MS - (autoSync ? 15_000 : 0) ||
      mem.degraded === true;

    // Only hit Supabase `dashboard_cache` when the per-instance memory cache
    // cannot answer cleanly — saves a DB read on every warm poll/UI refresh.
    const durable = memNeedsCheck
      ? await durableLoad<DashboardPayload>(ownerAdminId)
      : null;
    const durableAgeMs = durable ? Date.now() - durable.builtAtMs : Infinity;
    const durableMarkedStale =
      !!durable && durable.builtAtMs < Date.UTC(2000, 0, 1);
    const durableUsable =
      !!durable &&
      durableAgeMs <= STALE_DASHBOARD_MAX_AGE_MS &&
      credentialSetMatches(durable.payload.credentialIds, credRows);
    const lastResort =
      durable &&
      (durableAgeMs <= STALE_DASHBOARD_MAX_AGE_MS || durableMarkedStale)
        ? durable.payload
        : undefined;

    let payload: DashboardPayload | undefined = mem;
    if (!payload && durableUsable && durable) payload = durable.payload;

    // Rate-limit hold: serve the last payload, make no Ruijie calls.
    const cooling = coolingCred && !!payload;
    const dueWindow =
      !payload ||
      durableMarkedStale ||
      ageOf(payload) >= DASHBOARD_TTL_MS - (autoSync ? 15_000 : 0) ||
      payload.degraded === true;
    const needsRebuild = !cooling && (forceStatus || dueWindow);

    // When a regular 10m countdown/TTL rebuild runs (not merely post-Settings
    // `durableMarkedStale` where Sync devices just warmed `device_stores`),
    // force fresh status from Ruijie so a slightly-offset `statusCheckedAt`
    // never skips the live check.
    const forceLiveStatus =
      forceStatus ||
      (needsRebuild && !durableMarkedStale && !!payload);

    if (forceLiveStatus && !forceStatus) {
      await invalidateAllProviders();
      cacheClear(cacheKey);
    }

    let pendingRebuild: Promise<DashboardPayload> | null = null;
    let syncBuilt = false;
    let rebuilding = false;
    let rebuildError: string | null = null;

    if (needsRebuild) {
      pendingRebuild = runRebuild(ownerAdminId, cacheKey, credRows, {
        forceGeo: forceStatus,
        forceLiveStatus,
        prev: payload || lastResort,
        // Always pass the durable payload (even past the 6h UI staleness cap)
        // for outage-start seeding so reopening the site after an overnight or
        // weekend gap never resets received projects' offline timestamps.
        seedPrev: payload || lastResort || durable?.payload,
      });

      // Wait inline so countdown syncs and manual refreshes return the live
      // Ruijie device status directly (and finish durableSave before returning).
      try {
        const built = await orTimeout(pendingRebuild, FIRST_BUILD_WAIT_MS);
        if (built) {
          payload = built;
          syncBuilt = true;
        } else {
          rebuilding = true;
          if (payload) {
            cacheSet(cacheKey, payload, REVALIDATE_POLL_SECONDS * 1000);
          }
        }
      } catch (e) {
        rebuildError = e instanceof Error ? e.message : String(e);
        rebuilding = true;
      }
    }

    const uid = ownerAdminId;
    const backgroundBuild = !!pendingRebuild && !syncBuilt;
    if (pendingRebuild) {
      const pending = pendingRebuild;
      after(async () => {
        let fresh: DashboardPayload | null = null;
        try {
          fresh = await pending;
        } catch (e) {
          console.warn(
            "Dashboard rebuild failed:",
            e instanceof Error ? e.message : e
          );
        }
        if (fresh) {
          if (backgroundBuild) {
            // Push fresh data (and limit flags) to open dashboards — realtime
            // costs no Ruijie quota and avoids waiting for the next poll.
            await broadcastDashboardUpdate(uid, {
              rateLimitedCredentials: fresh.rateLimitedCredentials,
              degraded: fresh.degraded,
            }).catch(() => undefined);
          }
          // Telegram outage report — post-response: sending before the HTTP
          // response is what caused Netlify 502s on top of a long rebuild.
          await sendOfflineReports(uid, fresh).catch((e) =>
            console.warn(
              "Offline notifications failed:",
              e instanceof Error ? e.message : e
            )
          );
        }
        // Bot inbox housekeeping: link phone numbers and reply to new chats so
        // the bot responds within ~a minute of being messaged. Throttled inside
        // (one scan per minute per instance).
        await processTelegramInbox().catch(() => undefined);
      });
    } else if (payload) {
      const notifyKey = `notify-checked:v1:${uid}`;
      const lastCheckedBuild = cacheGet<number>(notifyKey);
      const currentBuild = typeof payload.builtAt === "number" ? payload.builtAt : 0;
      if (!lastCheckedBuild || lastCheckedBuild !== currentBuild) {
        cacheSet(notifyKey, currentBuild || Date.now(), NOTIFY_CHECK_MEM_TTL_MS);
        // Fresh hit — send inline (bounded): if a host froze after() before the
        // report went out, the next poll delivers it.
        await Promise.race([
          sendOfflineReports(uid, payload).catch(() => undefined),
          new Promise((resolve) => {
            const t = setTimeout(resolve, 12_000);
            (t as NodeJS.Timeout).unref?.();
          }),
        ]);
        after(() => processTelegramInbox().catch(() => undefined));
      }
    }

    // A degraded rebuild that produced no sites must not blank a dashboard an
    // older copy still has data for (rate limits / fleet failures do this).
    if (
      payload &&
      payload.projects.length === 0 &&
      payload.degraded &&
      lastResort &&
      lastResort.projects.length > 0
    ) {
      payload = lastResort;
    }

    // Nothing usable at all (first run and the build failed) — answer with an
    // explicit error instead of an empty-but-"successful" dashboard, so the
    // client shows the failure banner and retries with backoff.
    if (!payload) {
      return applyRefreshedAuth(
        NextResponse.json({
          projects: [],
          offlineDevices: [],
          offlineSites: [],
          rateLimitedCredentials: [],
          degraded: true,
          rebuilding: true,
          error: rebuildError || "Dashboard rebuild did not finish",
          statusIntervalSeconds: DEVICE_STATUS_INTERVAL_SECONDS,
          nextUpdateInSeconds: REVALIDATE_POLL_SECONDS,
          nextUpdateAt: Date.now() + REVALIDATE_POLL_SECONDS * 1000,
        }),
        refreshedTokens,
        request,
        sessionMeta
      );
    }

    // Overlay live cooldown state on every response — even when the dashboard
    // cache still holds a "healthy" payload from before code 44.
    const response = applyLiveRateLimits(payload, credRows);

    // Payloads cached before coordinate validation may still carry bogus
    // coords — strip them on the way out so the map never plots them, and
    // resolve any missing Region 10 provinces immediately across both
    // `projects` and `offlineSites` (which drives the By-province & Offline-sites panels).
    const sanitizeSiteGeo = (p: ProjectWithDevices) => {
      if (
        p.latitude != null &&
        p.longitude != null &&
        !isValidGeoForSite(p.name, p.latitude, p.longitude)
      ) {
        p.latitude = undefined;
        p.longitude = undefined;
        p.province = undefined;
      }
      if (!p.province) {
        p.province =
          inferRegion10Province(p.name, p.latitude, p.longitude) || undefined;
      }
      if ((p.latitude == null || p.longitude == null) && p.offlineCount > 0) {
        const fallback = fallbackRegion10Coords(p.name);
        if (fallback) {
          p.latitude = fallback.latitude;
          p.longitude = fallback.longitude;
        }
      }
    };
    for (const p of response.projects) sanitizeSiteGeo(p);
    for (const s of response.offlineSites) sanitizeSiteGeo(s);
    for (const d of response.offlineDevices) {
      if (
        d.latitude != null &&
        d.longitude != null &&
        !isValidGeoForSite(d.groupName || d.name, d.latitude, d.longitude)
      ) {
        d.latitude = undefined;
        d.longitude = undefined;
        d.province = undefined;
      }
      if (!d.province) {
        const owner = response.projects.find((p) => p.groupId === d.groupId);
        d.province =
          owner?.province ||
          inferRegion10Province(d.groupName || d.name, d.latitude, d.longitude) ||
          undefined;
      }
    }

    const ttl =
      response.degraded || response.rateLimitedCredentials.length > 0
        ? DEGRADED_TTL_MS
        : DASHBOARD_TTL_MS;
    // Re-seat TTL for degraded/limited payloads so the next request after the
    // cooldown expires rebuilds instead of serving stale data for another
    // status cycle. Skipped while a rebuild is already running — that entry
    // is the raw payload the rebuild will replace.
    if (ttl < DASHBOARD_TTL_MS && !rebuilding) {
      cacheSet(cacheKey, response, ttl);
    }

    // Next-update signal aligned directly to `builtAt + DASHBOARD_TTL_MS` so
    // every tab/device counts down to the exact moment the server cache expires
    // and triggers a real live sync when the countdown hits 00:00.
    const rateLimitedNow = response.rateLimitedCredentials.length > 0;
    const intervalMs = DEVICE_STATUS_INTERVAL_SECONDS * 1000;
    const builtAtForNext =
      typeof response.builtAt === "number" ? response.builtAt : Date.now();
    let nextUpdateAt = builtAtForNext + intervalMs;
    let nextUpdateInSeconds = Math.max(
      1,
      Math.ceil((nextUpdateAt - Date.now()) / 1000)
    );
    if (rateLimitedNow || response.degraded) {
      // Short poll so the banner drops as soon as the cooldown lifts.
      nextUpdateInSeconds = Math.ceil(DEGRADED_TTL_MS / 1000);
      nextUpdateAt = Date.now() + DEGRADED_TTL_MS;
    } else if (rebuilding || nextUpdateAt <= Date.now()) {
      nextUpdateInSeconds = REVALIDATE_POLL_SECONDS;
      nextUpdateAt = Date.now() + REVALIDATE_POLL_SECONDS * 1000;
    }

    const filteredResponse = filterDashboardPayload(response, allowedProjectSet);

    return applyRefreshedAuth(
      NextResponse.json({
        ...filteredResponse,
        realtimeUserId: ownerAdminId,
        statusIntervalSeconds: DEVICE_STATUS_INTERVAL_SECONDS,
        nextUpdateInSeconds,
        nextUpdateAt,
        rebuilding,
        error: rebuildError || undefined,
        access: accessMeta,
      }),
      refreshedTokens,
      request,
      sessionMeta
    );
  } catch (error) {
    // Last-resort durable fallback — a 500 with nothing in it is what left the
    // dashboard empty after a failed rebuild. Answer with the last known
    // payload (if any) plus the error so the client keeps sites on screen and
    // shows the retry banner.
    if (userId && creds) {
      try {
        const durable = await durableLoad<DashboardPayload>(userId);
        if (durable) {
          const response = filterDashboardPayload(
            applyLiveRateLimits(durable.payload, creds),
            allowedProjectSet
          );
          return applyRefreshedAuth(
            NextResponse.json({
              ...response,
              statusIntervalSeconds: DEVICE_STATUS_INTERVAL_SECONDS,
              nextUpdateInSeconds: REVALIDATE_POLL_SECONDS,
              nextUpdateAt: Date.now() + REVALIDATE_POLL_SECONDS * 1000,
              rebuilding: true,
              error:
                error instanceof Error ? error.message : "Internal server error",
              ...(accessMeta ? { access: accessMeta } : {}),
            }),
            refreshedTokens,
            request,
            sessionMeta
          );
        }
      } catch {
        // fall through to plain 500 below
      }
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error" },
      { status: 500 }
    );
  }
}

type CredentialRow = {
  id: string;
  name: string;
  app_id: string;
  secret: string;
  bootstrap_token: string | null;
  base_url: string | null;
  selected_group_ids: number[] | null;
  selected_received_group_ids: number[] | null;
  projects_cache?: unknown;
};

function hasRuijie(cred: CredentialRow): boolean {
  return Boolean(cred.app_id?.trim() && cred.secret?.trim());
}

function toRuijieCreds(cred: CredentialRow): RuijieCredentials {
  return {
    appId: cred.app_id,
    secret: cred.secret,
    bootstrapToken: cred.bootstrap_token || undefined,
    baseUrl: cred.base_url || undefined,
  };
}

interface DashboardPayload {
  projects: ProjectWithDevices[];
  offlineDevices: OfflineDevice[];
  offlineSites: ProjectWithDevices[];
  rateLimitedCredentials: RateLimitedCredential[];
  degraded: boolean;
  /** Credential set the payload was built from — used to detect enable/disable changes. */
  credentialIds?: string[];
  /** When this payload was built — rotates the Telegram report claim each cycle. */
  builtAt?: number;
}

/** True when the payload's credential set is exactly the currently-enabled set. */
function credentialSetMatches(
  ids: string[] | undefined,
  creds: CredentialRow[]
): boolean {
  return (
    Array.isArray(ids) &&
    ids.length === creds.length &&
    creds.every((c) => ids.includes(c.id))
  );
}

/**
 * Merge in-memory cooldown state into a (possibly cached) dashboard payload.
 *
 * Only DISABLED credentials are filtered out. A rate-limited credential keeps
 * showing its last-known sites — flagged via `rateLimitedCredentials` — because
 * hiding them made the dashboard look like sudden data loss the moment a quota
 * ran out. Last-known status with a visible quota banner is the accurate answer.
 */
function applyLiveRateLimits(
  payload: DashboardPayload,
  creds: CredentialRow[]
): DashboardPayload {
  const rateLimitedCredentials: RateLimitedCredential[] = [];

  for (const cred of creds) {
    if (!hasRuijie(cred)) continue;
    const status = getRateLimitStatus(toRuijieCreds(cred));
    if (status.limited) {
      rateLimitedCredentials.push({
        id: cred.id,
        name: cred.name,
        retryInSeconds: status.retryInSeconds,
      });
    }
  }

  // Prefer live cooldown; if none active, keep flags from a just-built payload
  // (15s TTL) so a limit hit during build is not lost on the next poll.
  const limitedCreds =
    rateLimitedCredentials.length > 0
      ? rateLimitedCredentials
      : (payload.rateLimitedCredentials || []);

  // `creds` is the currently-enabled set — sites from a credential that has
  // since been disabled must not be served even from a stale cached payload.
  // Rate-limited credentials are deliberately NOT hidden (see doc comment).
  const activeIds = new Set(creds.map((c) => c.id));
  const visible = (credentialId?: string) =>
    activeIds.has(credentialId || "");
  const projects = (payload.projects || []).filter((p) => visible(p.credentialId));
  const offlineDevices = (payload.offlineDevices || []).filter((d) =>
    visible(d.credentialId)
  );
  const offlineSites = (payload.offlineSites || []).filter((p) =>
    visible(p.credentialId)
  );

  return {
    ...payload,
    projects,
    offlineDevices,
    offlineSites,
    rateLimitedCredentials: limitedCreds,
    degraded: payload.degraded || limitedCreds.length > 0,
  };
}

async function buildDashboard(
  userId: string,
  creds: CredentialRow[],
  opts?: {
    forceGeo?: boolean;
    forceLiveStatus?: boolean;
    prev?: DashboardPayload;
    seedPrev?: DashboardPayload;
  }
): Promise<DashboardPayload> {
    const allProjects: ProjectWithDevices[] = [];
    const allOfflineDevices: OfflineDevice[] = [];
    let degraded = false;
    // A fresh code 44 on the shared quota: stop calling Ruijie for the rest of
    // this build so the remaining credentials are not flagged as limited too.
    let quotaHit = false;
    const rateLimitedCredentials: RateLimitedCredential[] = [];

    const markLimited = (cred: CredentialRow, retryInSeconds: number) => {
      if (rateLimitedCredentials.some((r) => r.id === cred.id)) return;
      rateLimitedCredentials.push({
        id: cred.id,
        name: cred.name,
        retryInSeconds: Math.max(retryInSeconds, 1),
      });
      degraded = true;
    };

    const omadaMap = await loadOmadaCredentialMap(
      userId,
      creds.map((c) => c.id)
    );

    // Flag every Ruijie credential already in cooldown before any call —
    // a rate limit hit during a previous request must show even if caches
    // would otherwise serve a full healthy payload.
    for (const cred of creds) {
      if (!hasRuijie(cred)) continue;
      const status = getRateLimitStatus(toRuijieCreds(cred));
      if (status.limited) markLimited(cred, status.retryInSeconds);
    }

    // A rate-limited credential can contribute no fresh data (its calls throw
    // immediately during cooldown). Instead of dropping its sites — which made
    // the dashboard look like sudden data loss — replace whatever the build
    // produced for it with the last-known payload's rows. They stay visible,
    // flagged via rateLimitedCredentials, until the quota window resets.
    const carryOverLimitedProjects = () => {
      const limitedIds = new Set(rateLimitedCredentials.map((r) => r.id));
      if (limitedIds.size === 0) return;
      for (let i = allProjects.length - 1; i >= 0; i--) {
        if (limitedIds.has(allProjects[i].credentialId || "")) {
          allProjects.splice(i, 1);
        }
      }
      for (let i = allOfflineDevices.length - 1; i >= 0; i--) {
        if (limitedIds.has(allOfflineDevices[i].credentialId || "")) {
          allOfflineDevices.splice(i, 1);
        }
      }
      const prev = opts?.prev;
      if (!prev) return;
      const freshKeys = new Set(
        allProjects.map((p) => `${p.credentialId}:${p.groupId}`)
      );
      for (const p of prev.projects || []) {
        if (
          limitedIds.has(p.credentialId || "") &&
          !freshKeys.has(`${p.credentialId}:${p.groupId}`)
        ) {
          allProjects.push(p);
        }
      }
      const freshDevKeys = new Set(
        allOfflineDevices.map((d) => `${d.credentialId}:${d.serialNumber}`)
      );
      for (const d of prev.offlineDevices || []) {
        if (
          limitedIds.has(d.credentialId || "") &&
          !freshDevKeys.has(`${d.credentialId}:${d.serialNumber}`)
        ) {
          allOfflineDevices.push(d);
        }
      }
    };

    // Index previous valid coordinates and already-known aggregate-only shared
    // groups so cold builds don't waste Ruijie calls on trees or empty warnlogs.
    const prevGeoByGroup = new Map<number, { latitude: number; longitude: number }>();
    for (const prevP of opts?.seedPrev?.projects || opts?.prev?.projects || []) {
      if (
        prevP.latitude != null &&
        prevP.longitude != null &&
        isValidGeoForSite(prevP.name, prevP.latitude, prevP.longitude)
      ) {
        prevGeoByGroup.set(prevP.groupId, {
          latitude: prevP.latitude,
          longitude: prevP.longitude,
        });
      }
    }
    const prevUnavailableIds = new Set<number>();
    for (const prevD of opts?.prev?.offlineDevices || []) {
      if (prevD.detailsUnavailable) prevUnavailableIds.add(prevD.groupId);
    }
    const prevOfflineByGroup = new Map<number, number>();
    for (const prevP of opts?.prev?.projects || []) {
      prevOfflineByGroup.set(prevP.groupId, prevP.offlineCount);
    }

    // Read persisted `projects_cache` (from Settings → Sync devices) lazily,
    // cached per credential so regular polls avoid downloading megabytes of JSONB.
    const parsedCacheByCred = new Map<
      string,
      ReturnType<typeof parseProjectsCache>
    >();
    const missingPcCredIds: string[] = [];
    for (const cred of creds) {
      if (cred.projects_cache !== undefined) {
        parsedCacheByCred.set(cred.id, parseProjectsCache(cred.projects_cache));
        continue;
      }
      const pcCached = cacheGet<ReturnType<typeof parseProjectsCache>>(
        `projects-cache:v1:${cred.id}`
      );
      if (pcCached !== undefined) {
        parsedCacheByCred.set(cred.id, pcCached);
      } else {
        missingPcCredIds.push(cred.id);
      }
    }
    if (missingPcCredIds.length > 0) {
      try {
        const sb = getSupabaseServiceRole();
        const { data: pcRows } = await sb
          .from("api_credentials")
          .select("id, projects_cache")
          .in("id", missingPcCredIds);
        for (const r of pcRows || []) {
          const cid = String((r as { id?: unknown }).id || "");
          const parsed = parseProjectsCache(
            (r as { projects_cache?: unknown }).projects_cache
          );
          if (cid) {
            parsedCacheByCred.set(cid, parsed);
            cacheSet(`projects-cache:v1:${cid}`, parsed, 15 * 60_000);
          }
        }
      } catch {
        // fallback to live tree fetch below
      }
    }

    // Shared sites live under a sharing credential that cannot read
    // `GET /group/{id}` (code 5). Seed coords from every owned tree first
    // so reverse-geocode still gets lat/lng when the owner is also linked.
    const ownedGeoByGroup = new Map<
      number,
      { latitude?: number; longitude?: number }
    >();
    const ownedGroupIds = new Set<number>();
    for (const cred of creds) {
      if (quotaHit) break;
      if (!hasRuijie(cred)) continue;
      const credentials = toRuijieCreds(cred);
      if (getRateLimitStatus(credentials).limited) continue;
      const pc = !opts?.forceGeo ? parsedCacheByCred.get(cred.id) : null;
      if (pc) {
        for (const p of pc.projects) {
          ownedGroupIds.add(p.groupId);
          const lat = p.latitude ?? prevGeoByGroup.get(p.groupId)?.latitude;
          const lng = p.longitude ?? prevGeoByGroup.get(p.groupId)?.longitude;
          if (lat != null && lng != null) {
            ownedGeoByGroup.set(p.groupId, { latitude: lat, longitude: lng });
          }
        }
        continue;
      }
      try {
        for (const p of await getProjects(credentials)) {
          ownedGroupIds.add(p.groupId);
          if (p.latitude != null && p.longitude != null) {
            ownedGeoByGroup.set(p.groupId, {
              latitude: p.latitude,
              longitude: p.longitude,
            });
          }
        }
      } catch (e) {
        if (isRateLimitError(e)) {
          markLimited(cred, getRateLimitStatus(credentials).retryInSeconds || 30);
          quotaHit = true;
        }
        // Tree unavailable — per-credential getGroupGeo still runs below.
      }
    }

    // Fetch every credential's fleet before building rows. Shared/received
    // projects deny maint/devices (code 5) for the *receiving* credential, but
    // the owning credential's fleet carries the same groupId with real
    // onlineStatus + lastOnline — without this the offline panels show no time.
    const fleetByGroup = new Map<number, RuijieDevice[]>();
    const fleetByCred = new Map<string, RuijieDevice[]>();
    for (const cred of creds) {
      if (quotaHit) break;
      if (!hasRuijie(cred)) continue;
      const credentials = toRuijieCreds(cred);
      if (getRateLimitStatus(credentials).limited) continue;
      const pc = !opts?.forceGeo ? parsedCacheByCred.get(cred.id) : null;
      const rootGroupId =
        pc && pc.tree.length === 1
          ? pc.tree[0].groupId
          : pc && pc.tree.length > 1
            ? 0
            : undefined;
      let fleet: RuijieDevice[] = [];
      try {
        const rawFleet = await getFleetDevices(credentials, {
          rootGroupId,
          force: opts?.forceLiveStatus,
        });
        fleet = rawFleet.map((d) => ({
          ...d,
          lastOnline: normalizeEpochMs(d.lastOnline),
          createTime: normalizeEpochMs(d.createTime),
        }));
      } catch (e) {
        if (isRateLimitError(e)) {
          const st = getRateLimitStatus(credentials);
          markLimited(cred, st.retryInSeconds || 30);
          quotaHit = true;
          carryOverLimitedProjects();
          continue;
        }
        console.error("Fleet fetch failed, omitting device details:", e);
        fleet = [];
        degraded = true;
      }
      fleetByCred.set(cred.id, fleet);
      for (const d of fleet) {
        for (const gid of d.buildingId && d.buildingId !== d.groupId
          ? [d.groupId, d.buildingId]
          : [d.groupId]) {
          const list = fleetByGroup.get(gid) || [];
          if (!list.some((x) => x.serialNumber === d.serialNumber)) list.push(d);
          fleetByGroup.set(gid, list);
        }
      }
    }
    const buildingWarnTimeByGroup = new Map<number, number>();
    const warnLogDeadline = Date.now() + (opts?.forceGeo ? 10_000 : 3000);

    // Lazy per-group warn logs — only fetched for shared projects that need
    // device identity. The global warnlog list is capped (5 pages), so groups
    // deep in history never appear in it; `group_id` scopes the query.
    // Reuse/refresh policy lives with the module-scope `warnLogsByGroup`.
    // `preferCredId` is the credential that received the project — it is the
    // one that can see its alarms, so it usually answers on the first try.
    const loadWarnLogsForGroup = async (
      groupId: number,
      offlineCount: number,
      preferCredId?: string,
      forceRefresh?: boolean
    ): Promise<RuijieWarnLog[]> => {
      const hit = warnLogsByGroup.get(groupId);
      const offlineCountChanged = Boolean(hit && hit.offlineCount !== offlineCount);
      if (
        !forceRefresh &&
        hit &&
        !offlineCountChanged &&
        Date.now() - hit.fetchedAt < WARN_LOG_MAX_AGE_MS
      ) {
        return hit.rows;
      }

      const ordered = preferCredId
        ? creds.filter((c) => c.id === preferCredId)
        : creds;

      let rows: RuijieWarnLog[] = [];
      let answered = false;
      for (const c of ordered) {
        if (quotaHit) break;
        if (!hasRuijie(c)) continue;
        const credentials = toRuijieCreds(c);
        if (getRateLimitStatus(credentials).limited) continue;
        try {
          rows = await getWarnLogsForGroup(credentials, groupId, {
            force: Boolean(forceRefresh || offlineCountChanged),
          });
          answered = true;
        } catch (e) {
          if (isRateLimitError(e)) {
            const st = getRateLimitStatus(credentials);
            markLimited(c, st.retryInSeconds || 30);
            quotaHit = true;
            continue;
          }
          continue; // try next credential
        }
        if (rows.length > 0) break;
      }

      // Only remember answers a credential actually gave — a rate-limited
      // build must not freeze empty rows in place of a future fetch.
      if (answered) {
        warnLogsByGroup.set(groupId, {
          rows,
          fetchedAt: Date.now(),
          offlineCount,
        });
      }
      return rows;
    };

    for (const cred of creds) {
      if (quotaHit) break;
      if (!hasRuijie(cred)) continue;

      const credentials: RuijieCredentials = toRuijieCreds(cred);

      // Already cooling down — skip all Ruijie calls; hide this account's projects.
      const preStatus = getRateLimitStatus(credentials);
      if (preStatus.limited) {
        markLimited(cred, preStatus.retryInSeconds);
        continue;
      }

      // A credential with no owned projects and no shared projects selected
      // contributes nothing to the dashboard — never call Ruijie for it, so it
      // cannot be rate-limited (or drag the shared quota down) either.
      const ownedSel = cred.selected_group_ids as number[] | null;
      const receivedSel = cred.selected_received_group_ids as number[] | null;
      const skipOwned = Array.isArray(ownedSel) && ownedSel.length === 0;
      const skipReceived =
        Array.isArray(receivedSel) && receivedSel.length === 0;
      if (skipOwned && skipReceived) continue;

      // Fetch received/shared projects (1 API call, already has device counts).
      // Explicit empty selection owns no shared groups — skip the list call.
      try {
        const receivedAll = skipReceived
          ? []
          : await getReceivedProjects(credentials);
        // Shared selection: null = all, [] = none, array = specific IDs.
        const received = skipReceived
          ? []
          : receivedSel === null || receivedSel === undefined
            ? receivedAll
            : receivedAll.filter((rp) => receivedSel.includes(rp.groupId));
        for (const rp of received) {
          let onlineCount = 0;
          let offlineCount = 0;
          let totalCount = 0;
          for (const dt of rp.devTypeDetail || []) {
            onlineCount += dt.onCount;
            offlineCount += dt.offCount;
            totalCount += dt.totalCount;
          }
          // Fully recovered — drop the old rows so the next outage refetches
          // instead of matching the previous one's device identities.
          if (offlineCount === 0) warnLogsByGroup.delete(rp.groupId);

          // Shared projects deny maint/devices (code 5) — never call it.
          // Prefer the owning credential's fleet slice for this group (real
          // lastOnline / names / IPs); fall back to warn-log identity.
          let devices: RuijieDevice[] = [];
          let devicesFromWarnLog = false;
          if (offlineCount > 0) {
            devices = fleetByGroup.get(rp.groupId) || [];
            if (devices.length === 0) {
              for (const dt of rp.devTypeDetail || []) {
                if (dt.buildingId && dt.buildingId !== rp.groupId) {
                  const byBuilding = fleetByGroup.get(dt.buildingId);
                  if (byBuilding?.length) {
                    devices = byBuilding;
                    break;
                  }
                }
              }
            }
            const prevOffline = prevOfflineByGroup.get(rp.groupId);
            const offlineCountChanged =
              prevOffline !== undefined && prevOffline !== offlineCount;
            if (
              devices.length === 0 &&
              Date.now() < warnLogDeadline &&
              (!prevUnavailableIds.has(rp.groupId) ||
                offlineCountChanged ||
                opts?.forceGeo ||
                opts?.forceLiveStatus)
            ) {
              const logs = await loadWarnLogsForGroup(
                rp.groupId,
                offlineCount,
                cred.id,
                Boolean(opts?.forceLiveStatus || offlineCountChanged)
              );
              devices = warnLogsToDevices(logs, rp.groupId, offlineCount);
              devicesFromWarnLog = devices.length > 0;
              if (devices.length === 0) {
                const buildingTs = warnLogBuildingTimestamp(logs, rp.groupId);
                if (buildingTs > 0) {
                  buildingWarnTimeByGroup.set(rp.groupId, buildingTs);
                }
              }
            }
          }

          // Warn-log rows are offline-only samples — keep aggregate counts
          // from devTypeDetail so online/total stay accurate.
          const resolvedOnline = devices.length > 0 && !devicesFromWarnLog
            ? devices.filter((d) => d.onlineStatus === "ON").length
            : devicesFromWarnLog
              ? Math.max(0, onlineCount)
              : onlineCount;
          const resolvedOffline = devices.length > 0 && !devicesFromWarnLog
            ? devices.filter((d) => d.onlineStatus !== "ON").length
            : offlineCount;
          const resolvedTotal = devices.length > 0 && !devicesFromWarnLog
            ? devices.length
            : totalCount;

          // Shared sites are not in this credential's tree — prefer coords
          // from the owning account's tree. Only ask group detail for groups
          // one of our credentials owns: for foreign shared groups the API
          // answers code 5, and repeating that per cycle burns rate limit.
          let receivedLat: number | undefined;
          let receivedLng: number | undefined;
          const ownedGeo = ownedGeoByGroup.get(rp.groupId);
          if (ownedGeo) {
            receivedLat = ownedGeo.latitude;
            receivedLng = ownedGeo.longitude;
          } else if (ownedGroupIds.has(rp.groupId)) {
            try {
              const geo = await getGroupGeo(credentials, rp.groupId);
              receivedLat = geo.latitude;
              receivedLng = geo.longitude;
            } catch {
              // coords optional — province falls back to Unknown
            }
          }

          allProjects.push({
            groupId: rp.groupId,
            name: rp.groupName,
            type: "RECEIVED",
            description: `Shared by ${rp.tenantName}`,
            businessType: rp.businessType,
            credentialId: cred.id,
            credentialName: cred.name,
            devices,
            onlineCount: resolvedOnline,
            offlineCount: resolvedOffline,
            totalCount: resolvedTotal,
            latitude: receivedLat,
            longitude: receivedLng,
          });

          // Use real device data for offline devices list
          if (devices.length > 0) {
            for (const device of devices) {
              if (device.onlineStatus !== "ON") {
                allOfflineDevices.push({
                  ...device,
                  credentialId: cred.id,
                  credentialName: cred.name,
                });
              }
            }
          } else if (resolvedOffline > 0) {
            // Shared projects: Ruijie Open API denies device-list access
            // (code 5) and warn log had no matching device rows — only
            // aggregate counts exist. Add a summary row so the Offline
            // Devices panel isn't empty while sites are offline.
            const breakdown = (rp.devTypeDetail || [])
              .filter((dt) => dt.offCount > 0)
              .map((dt) => `${dt.offCount}× ${dt.commonType || dt.productType}`)
              .join(", ");

            allOfflineDevices.push({
              serialNumber: `shared-summary-${rp.groupId}`,
              productClass: breakdown,
              productType: "",
              commonType: "",
              onlineStatus: "OFF",
              aliasName: rp.groupName,
              name: rp.groupName,
              localIp: "",
              cpeIp: "",
              mac: "",
              groupName: rp.groupName,
              parentGroupName: "",
              buildingId: rp.groupId,
              groupId: rp.groupId,
              lastOnline: 0,
              createTime: 0,
              staNums: 0,
              staActiveNums: 0,
              softwareVersion: "",
              credentialId: cred.id,
              credentialName: cred.name,
              detailsUnavailable: true,
              offlineCount: resolvedOffline,
            });
          }
        }
      } catch (e) {
        if (isRateLimitError(e)) {
          const st = getRateLimitStatus(credentials);
          markLimited(cred, st.retryInSeconds || 30);
          quotaHit = true;
          carryOverLimitedProjects();
          continue;
        }
        console.error("Failed to fetch received projects:", e);
        degraded = true;
      }

      // Owned projects: one paginated fleet fetch, then slice per group.
      // NEVER fall back to 130 per-project calls — that alone exceeds 5k/day.
      try {
        const pc = !opts?.forceGeo ? parsedCacheByCred.get(cred.id) : null;
        const allProjectsFromCred: RuijieProject[] = pc
          ? pc.projects.map((p) => {
              const prevGeo = prevGeoByGroup.get(p.groupId);
              return {
                groupId: p.groupId,
                name: p.name,
                type: p.type,
                description: p.description,
                businessType: "",
                latitude: p.latitude ?? prevGeo?.latitude,
                longitude: p.longitude ?? prevGeo?.longitude,
              };
            })
          : await getProjects(credentials);
        const selectedIds = cred.selected_group_ids as number[] | null;
        // Leaf projects only — expand any legacy parent IDs to their leaves.
        // expandSelectionToLeaves returns null when every leaf is selected.
        let projects = allProjectsFromCred;
        if (selectedIds !== null) {
          // Live tree is ideal, but a cold start / transient failure must not
          // drop the credential's sites — fall back to the snapshot persisted
          // by Settings → Sync devices so the saved selection still applies.
          let tree: ProjectTreeNode[] | undefined = pc?.tree;
          if (!tree) {
            try {
              ({ tree } = await fetchProjectTree(credentials));
            } catch (treeErr) {
              if (isRateLimitError(treeErr)) throw treeErr;
              tree = parseProjectsCache(cred.projects_cache)?.tree;
            }
          }
          if (!tree) {
            throw new Error("Project tree unavailable");
          }
          const expanded = expandSelectionToLeaves(tree, selectedIds);
          if (expanded === null) {
            projects = allProjectsFromCred;
          } else {
            const leafSelected = new Set(expanded);
            projects = allProjectsFromCred.filter((p) =>
              leafSelected.has(p.groupId)
            );
          }
        }

        // Fleet already fetched (and rate-limit checked) in the pre-pass.
        const fleet = fleetByCred.get(cred.id) || [];

        const byGroup = new Map<number, RuijieDevice[]>();
        for (const d of fleet) {
          const list = byGroup.get(d.groupId) || [];
          list.push(d);
          byGroup.set(d.groupId, list);
        }

        for (const project of projects) {
          const existing = allProjects.find(
            (p) => p.groupId === project.groupId
          );
          if (existing) {
            // Received row was added first under a sharing credential that
            // cannot read coords — backfill from the owning tree.
            if (existing.latitude == null && project.latitude != null) {
              existing.latitude = project.latitude;
              existing.longitude = project.longitude;
            }
            continue;
          }

          const devices = byGroup.get(project.groupId) || [];
          const onlineCount = devices.filter(
            (d) => d.onlineStatus === "ON"
          ).length;
          const offlineCount = devices.length - onlineCount;

          allProjects.push({
            ...project,
            credentialId: cred.id,
            credentialName: cred.name,
            devices,
            onlineCount,
            offlineCount,
            totalCount: devices.length,
          });

          for (const device of devices) {
            if (device.onlineStatus !== "ON") {
              allOfflineDevices.push({
                ...device,
                credentialId: cred.id,
                credentialName: cred.name,
              });
            }
          }
        }
      } catch (e) {
        if (isRateLimitError(e)) {
          const st = getRateLimitStatus(credentials);
          markLimited(cred, st.retryInSeconds || 30);
          quotaHit = true;
          carryOverLimitedProjects();
          continue;
        }
        console.error("Failed to fetch owned projects:", e);
        degraded = true;
      }
    }

    // Shared quota exhausted mid-build: stop here and hand back the previous
    // payload. The remaining credentials never got a 44 of their own, so they
    // are neither flagged nor hidden — their last known projects stay up.
    if (quotaHit && opts?.prev) return opts.prev;

    // TP-Link Omada Northbound OpenAPI pass (isolated from Ruijie rate limits;
    // supports projects with Omada only OR Ruijie + Omada together).
    for (const cred of creds) {
      const omadaCfg = omadaMap.get(cred.id);
      if (!omadaCfg?.omadaClientId || !omadaCfg?.omadaClientSecret) continue;
      if (
        Array.isArray(omadaCfg.selectedOmadaSiteIds) &&
        omadaCfg.selectedOmadaSiteIds.length === 0
      ) {
        continue;
      }

      try {
        const inventories = await getOmadaSitesWithDevices(
          {
            clientId: omadaCfg.omadaClientId,
            clientSecret: omadaCfg.omadaClientSecret,
            baseUrl: omadaCfg.omadaBaseUrl,
            omadacId: omadaCfg.omadaOmadacId,
            credentialId: cred.id,
          },
          {
            selectedSiteIds: omadaCfg.selectedOmadaSiteIds,
            force: Boolean(opts?.forceLiveStatus || opts?.forceGeo),
          }
        );

        for (const item of inventories) {
          let devices = item.devices;
          if (item.offlineReason) {
            degraded = true;
            const prevOmadaProj = opts?.prev?.projects?.find(
              (p) =>
                p.credentialId === cred.id &&
                p.groupId === item.project.groupId
            );
            if (prevOmadaProj && prevOmadaProj.devices?.length) {
              devices = prevOmadaProj.devices;
            }
          }

          const prevGeo = prevGeoByGroup.get(item.project.groupId);
          const lat = item.project.latitude ?? prevGeo?.latitude;
          const lng = item.project.longitude ?? prevGeo?.longitude;

          const onlineCount = devices.filter(
            (d) => d.onlineStatus === "ON"
          ).length;
          const offlineCount = devices.length - onlineCount;

          allProjects.push({
            ...item.project,
            latitude: lat,
            longitude: lng,
            credentialId: cred.id,
            credentialName: cred.name,
            devices,
            onlineCount,
            offlineCount,
            totalCount: devices.length,
          });

          for (const device of devices) {
            if (device.onlineStatus !== "ON") {
              allOfflineDevices.push({
                ...device,
                credentialId: cred.id,
                credentialName: cred.name,
              });
            }
          }
        }
      } catch (e) {
        console.error("Failed to fetch Omada projects:", e);
        degraded = true;
        // Carry over previous Omada rows for this credential on transient error.
        for (const prevP of opts?.prev?.projects || []) {
          if (prevP.credentialId === cred.id && prevP.type === "OMADA") {
            allProjects.push(prevP);
          }
        }
        for (const prevD of opts?.prev?.offlineDevices || []) {
          if (
            prevD.credentialId === cred.id &&
            (opts?.prev?.projects || []).some(
              (p) => p.groupId === prevD.groupId && p.type === "OMADA"
            )
          ) {
            allOfflineDevices.push(prevD);
          }
        }
      }
    }

    // Codes 44 can be swallowed by stale-on-error inside cacheFetch —
    // re-check every Ruijie credential's cooldown so the banner still appears.
    for (const cred of creds) {
      if (!hasRuijie(cred)) continue;
      const status = getRateLimitStatus(toRuijieCreds(cred));
      if (status.limited) markLimited(cred, status.retryInSeconds);
    }

    // Final pass — swap any leftover rows for limited credentials with their
    // last-known payload rows so their sites stay on screen.
    carryOverLimitedProjects();

    // Reject bogus site coordinates (0,0, swapped lat/lng, foreign hits)
    // before they are plotted: clear them so the group-geo and name-geocode
    // passes below get a chance to place the site correctly.
    for (const p of allProjects) {
      if (p.latitude == null || p.longitude == null) {
        const prevGeo = prevGeoByGroup.get(p.groupId);
        if (prevGeo) {
          p.latitude = prevGeo.latitude;
          p.longitude = prevGeo.longitude;
        }
      }
      if (
        p.latitude != null &&
        p.longitude != null &&
        !isValidGeoForSite(p.name, p.latitude, p.longitude)
      ) {
        p.latitude = undefined;
        p.longitude = undefined;
      }
    }

    // Prioritize offline sites first so map pins for offline sites are always
    // resolved ahead of online sites inside the time budget.
    const geoQueue = [...allProjects].sort(
      (a, b) => (b.offlineCount > 0 ? 1 : 0) - (a.offlineCount > 0 ? 1 : 0)
    );

    // Last-chance coords for sites still missing lat/lng (e.g. shared from a
    // tenant we do not own and not present in any linked owned tree).
    // Budgeted: denied group-geo lookups must not stall Sync Data.
    // Manual Sync Data may spend longer — user is explicitly waiting.
    const lastChanceDeadline =
      Date.now() + (opts?.forceGeo ? 6000 : 2500);
    for (const p of geoQueue) {
      if (Date.now() > lastChanceDeadline) break;
      if (p.totalCount <= 0) continue;
      if (p.latitude != null && p.longitude != null) continue;
      // Group detail answers code 5 for shared groups we do not own; asking
      // for them every cycle spends rate limit on a guaranteed denial.
      if (!ownedGroupIds.has(p.groupId)) continue;
      for (const cred of creds) {
        if (Date.now() > lastChanceDeadline) break;
        if (!hasRuijie(cred)) continue;
        const credentials = toRuijieCreds(cred);
        if (getRateLimitStatus(credentials).limited) continue;
        try {
          const geo = await getGroupGeo(credentials, p.groupId);
          if (isValidGeoForSite(p.name, geo.latitude, geo.longitude)) {
            p.latitude = geo.latitude;
            p.longitude = geo.longitude;
            break;
          }
        } catch {
          // try next credential
        }
      }
    }

    // Batch-load all missing site-name geocode entries in 1 Supabase query.
    await warmGeoCacheBatch(
      geoQueue
        .filter((p) => p.totalCount > 0 && (p.latitude == null || p.longitude == null))
        .map((p) => geoSiteNameCacheKey(p.groupId))
    );

    // Shared-from-external sites: Ruijie denies group geo for every linked
    // credential. Fall back to place-name geocode (municipality in site label).
    // Kept bounded so sync responses stay well inside the serverless timeout.
    const nameGeoDeadline = Date.now() + (opts?.forceGeo ? 12_000 : 3000);
    for (const p of geoQueue) {
      if (Date.now() > nameGeoDeadline) break;
      if (p.totalCount <= 0) continue;
      if (p.latitude != null && p.longitude != null) continue;
      try {
        const named = await geocodeSiteName(p.name, p.groupId);
        if (named && isValidGeoForSite(p.name, named.latitude, named.longitude)) {
          p.latitude = named.latitude;
          p.longitude = named.longitude;
        }
      } catch {
        // province still resolves via inferRegion10Province below
      }
    }

    // For any Region 10 site still missing coordinates (e.g. Nominatim budget
    // reached or offline site without Ruijie coords), assign municipality/city
    // centroid coords so every offline site appears on the dashboard map.
    for (const p of allProjects) {
      if (p.totalCount <= 0) continue;
      if (p.latitude != null && p.longitude != null) continue;
      const fallback = fallbackRegion10Coords(p.name);
      if (fallback) {
        p.latitude = fallback.latitude;
        p.longitude = fallback.longitude;
      }
    }

    // Resolve province from site lat/lng (leaf group tree) + deterministic
    // Region 10 site-name inference so shared/HUC sites never show Unknown.
    const geoByGroup = new Map<number, { latitude?: number; longitude?: number }>();
    for (const p of allProjects) {
      if (p.latitude != null && p.longitude != null) {
        geoByGroup.set(p.groupId, {
          latitude: p.latitude,
          longitude: p.longitude,
        });
      }
    }
    await warmGeoCacheBatch(
      allProjects
        .filter((p) => p.latitude != null && p.longitude != null)
        .map((p) => geoProvinceKey(p.latitude as number, p.longitude as number))
    );

    await Promise.all(
      allProjects.map(async (p) => {
        const inferred = inferRegion10Province(p.name, p.latitude, p.longitude);
        if (p.latitude != null && p.longitude != null) {
          try {
            p.province =
              (await reverseGeocodeProvince(p.latitude, p.longitude)) ||
              inferred ||
              undefined;
          } catch {
            p.province = inferred || undefined;
          }
        } else {
          p.province = inferred || undefined;
        }
      })
    );
    // Offline devices inherit the site's coordinates/province for display.
    for (const d of allOfflineDevices) {
      const geo = geoByGroup.get(d.groupId);
      if (geo) {
        if (d.latitude == null) d.latitude = geo.latitude;
        if (d.longitude == null) d.longitude = geo.longitude;
      }
      const owner = allProjects.find((p) => p.groupId === d.groupId);
      if (owner?.province && !d.province) d.province = owner.province;
      if (!d.province) {
        d.province =
          inferRegion10Province(d.groupName || d.name, d.latitude, d.longitude) ||
          undefined;
      }
    }

    // Offline day / time: sites with readable devices take it from their
    // oldest device's lastOnline. Shared projects from tenants this account
    // cannot query expose only counts (device list → code 5, warn log → empty)
    // — track when the outage was first observed in a durable Supabase store
    // independent of `dashboard_cache`, so cold starts, browser reopens,
    // overnight/weekend gaps, and cache clears never reset offline durations.
    const observedAt = Date.now();
    const {
      map: outageStarts,
      lastSyncedAt,
      fromFallback: outageFromFallback,
    } = await loadOutageStarts(userId);
    const seedSource = opts?.seedPrev || opts?.prev;
    seedOutageStartsFromPrev(
      outageStarts,
      seedSource?.projects?.map((prevP) => ({
        groupId: prevP.groupId,
        offlineCount: prevP.offlineCount,
        oldestOffline: prevP.oldestOffline,
        hasDeviceLastOnline: oldestOfflineFromDevices(prevP.devices || []) > 0,
      })),
      seedSource?.builtAt,
      lastSyncedAt
    );
    seedOutageStartsFromLegacyDisk(outageStarts, observedAt, lastSyncedAt);

    const { resolved, removedGroupIds, dirty } = reconcileOutageStarts(
      outageStarts,
      allProjects.map((p) => {
        const fromDevices = oldestOfflineFromDevices(p.devices);
        const fromBuildingWarn = buildingWarnTimeByGroup.get(p.groupId) || 0;
        const derivedOldestOffline =
          fromDevices > 0 ? fromDevices : fromBuildingWarn;
        return {
          groupId: p.groupId,
          totalCount: p.totalCount,
          offlineCount: p.offlineCount,
          derivedOldestOffline,
        };
      }),
      observedAt
    );

    for (const p of allProjects) {
      const oldest = resolved.get(p.groupId);
      if (oldest) p.oldestOffline = oldest;
    }

    if (dirty || lastSyncedAt === 0) {
      await saveOutageStarts(userId, outageStarts, removedGroupIds, observedAt, {
        cleanupFallback: outageFromFallback,
      });
    }

    // Rows without a vendor-reported lastOnline/lastSeen (shared Ruijie projects
    // and Omada devices without lastSeen) inherit the durable outage start so
    // Offline devices shows exact duration matching Offline sites.
    for (const d of allOfflineDevices) {
      if (d.lastOnline > 0) continue;
      const owner = allProjects.find((p) => p.groupId === d.groupId);
      if (owner?.oldestOffline) d.lastOnline = owner.oldestOffline;
    }

    // Sites = only projects that actually have devices. Root/sub-root
    // containers, empty groups, and zero-count rows are never counted.
    const siteProjects = allProjects.filter((p) => p.totalCount > 0);

    // A site is offline only when it actually has offline devices.
    const offlineSites = siteProjects.filter((p) => p.offlineCount > 0);

    return {
      projects: siteProjects,
      offlineDevices: allOfflineDevices,
      offlineSites,
      rateLimitedCredentials,
      degraded,
      credentialIds: creds.map((c) => c.id),
      builtAt: Date.now(),
    };
}
