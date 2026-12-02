import { getSupabaseServiceRole } from "./supabase";
import {
  loadOutageStarts,
  saveOutageStarts,
  seedOutageStartsFromPrev,
  reconcileOutageStarts,
  SiteOutageObservation,
} from "./outage-store";

const DEFAULT_BASE_URL = "https://cloud-as.ruijienetworks.com";
const DEFAULT_BOOTSTRAP_TOKEN = "d63dss0a81e4415a889ac5b78fsc904a";
const REQUEST_TIMEOUT_MS = 15_000;
const MIN_REQUEST_INTERVAL_MS = 500;
/**
 * If the user's dashboard was rebuilt more recently than this, an open browser
 * is already keeping `outage_starts` up to date — skip background polling for
 * that user to avoid spending extra Ruijie quota.
 */
const RECENT_DASHBOARD_SKIP_MS = 10 * 60_000;

interface CredRow {
  id: string;
  user_id: string;
  name: string;
  app_id: string;
  secret: string;
  bootstrap_token: string | null;
  base_url: string | null;
  is_active: boolean | null;
  selected_received_group_ids: number[] | null;
}

interface RawReceivedProject {
  groupId: number;
  devTypeDetail?: Array<{
    onCount: number;
    offCount: number;
    totalCount: number;
  }>;
}

interface DashboardCacheRow {
  user_id: string;
  built_at: string | null;
  payload?: {
    builtAt?: number;
    projects?: Array<{
      groupId: number;
      offlineCount: number;
      oldestOffline?: number;
      devices?: Array<{ onlineStatus: string; lastOnline: number }>;
    }>;
  };
}

let lastCallAt = 0;

async function spacedFetch(url: string, init?: RequestInit): Promise<Response> {
  const wait = MIN_REQUEST_INTERVAL_MS - (Date.now() - lastCallAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallAt = Date.now();
  return fetch(url, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

async function fetchReceivedForCred(
  cred: CredRow
): Promise<{ groups: RawReceivedProject[]; rateLimited: boolean }> {
  const baseUrl = cred.base_url || DEFAULT_BASE_URL;
  const bootstrap = cred.bootstrap_token || DEFAULT_BOOTSTRAP_TOKEN;

  const tokenRes = await spacedFetch(
    `${baseUrl}/service/api/oauth20/client/access_token?token=${bootstrap}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appid: cred.app_id, secret: cred.secret }),
    }
  );
  const tokenData = (await tokenRes.json().catch(() => null)) as {
    code?: number;
    accessToken?: string;
  } | null;

  if (tokenData?.code === 44) return { groups: [], rateLimited: true };
  if (tokenData?.code !== 0 || !tokenData.accessToken) {
    return { groups: [], rateLimited: false };
  }

  const listRes = await spacedFetch(
    `${baseUrl}/service/api/network/cooperate/share/imported-project/list` +
      `?pageNum=1&pageSize=500&access_token=${tokenData.accessToken}`
  );
  const ct = listRes.headers.get("content-type") || "";
  if (!ct.includes("application/json")) {
    return { groups: [], rateLimited: false };
  }
  const listData = (await listRes.json().catch(() => null)) as {
    code?: number;
    sharedGroupList?: RawReceivedProject[];
  } | null;

  if (listData?.code === 44) return { groups: [], rateLimited: true };
  if (listData?.code !== 0) return { groups: [], rateLimited: false };

  return { groups: listData.sharedGroupList || [], rateLimited: false };
}

export interface SyncOutagesSummary {
  usersChecked: number;
  usersSkippedRecent: number;
  receivedGroupsObserved: number;
  rateLimited: boolean;
}

/**
 * Background poll of received/shared projects across all users so outage start
 * times and recoveries are recorded accurately even when no browser is open.
 *
 * Uses only 1 `imported-project/list` call per active credential that monitors
 * received projects, and skips users whose dashboard already synced in the last
 * 10 minutes.
 */
export async function syncReceivedOutagesForAllUsers(): Promise<SyncOutagesSummary> {
  const sb = getSupabaseServiceRole();
  const { data: credsData, error } = await sb
    .from("api_credentials")
    .select(
      "id, user_id, name, app_id, secret, bootstrap_token, base_url, is_active, selected_received_group_ids"
    )
    .eq("is_active", true);

  if (error || !credsData?.length) {
    return {
      usersChecked: 0,
      usersSkippedRecent: 0,
      receivedGroupsObserved: 0,
      rateLimited: false,
    };
  }

  const byUser = new Map<string, CredRow[]>();
  for (const raw of credsData as unknown as CredRow[]) {
    const sel = raw.selected_received_group_ids;
    if (Array.isArray(sel) && sel.length === 0) continue;
    const list = byUser.get(raw.user_id) || [];
    list.push(raw);
    byUser.set(raw.user_id, list);
  }

  let usersChecked = 0;
  let usersSkippedRecent = 0;
  let receivedGroupsObserved = 0;
  let rateLimited = false;

  for (const [userId, creds] of byUser) {
    if (rateLimited) break;

    // Skip when an open dashboard already rebuilt recently.
    const { data: cacheRow } = await sb
      .from("dashboard_cache")
      .select("user_id, built_at, payload")
      .eq("user_id", userId)
      .maybeSingle();

    const row = cacheRow as DashboardCacheRow | null;
    const builtAtMs = row?.built_at ? Date.parse(row.built_at) : NaN;
    if (
      Number.isFinite(builtAtMs) &&
      Date.now() - builtAtMs < RECENT_DASHBOARD_SKIP_MS
    ) {
      usersSkippedRecent++;
      continue;
    }

    const observations: SiteOutageObservation[] = [];
    for (const cred of creds) {
      if (rateLimited) break;
      try {
        const res = await fetchReceivedForCred(cred);
        if (res.rateLimited) {
          rateLimited = true;
          break;
        }
        const sel = cred.selected_received_group_ids;
        const filtered =
          sel === null || sel === undefined
            ? res.groups
            : res.groups.filter((rp) => sel.includes(rp.groupId));

        for (const rp of filtered) {
          let offlineCount = 0;
          let totalCount = 0;
          for (const dt of rp.devTypeDetail || []) {
            offlineCount += dt.offCount || 0;
            totalCount += dt.totalCount || 0;
          }
          if (totalCount <= 0) continue;
          observations.push({
            groupId: rp.groupId,
            totalCount,
            offlineCount,
            derivedOldestOffline: 0,
          });
        }
      } catch (e) {
        console.warn(
          `[outage-sync] cred "${cred.name}" failed:`,
          e instanceof Error ? e.message : e
        );
      }
    }

    if (observations.length === 0) continue;

    const observedAt = Date.now();
    const { map: outageStarts, lastSyncedAt } = await loadOutageStarts(userId);
    if (row?.payload?.projects?.length) {
      seedOutageStartsFromPrev(
        outageStarts,
        row.payload.projects.map((p) => ({
          groupId: p.groupId,
          offlineCount: p.offlineCount,
          oldestOffline: p.oldestOffline,
          hasDeviceLastOnline: (p.devices || []).some(
            (d) => d.onlineStatus !== "ON" && d.lastOnline > 0
          ),
        })),
        row.payload.builtAt || (Number.isFinite(builtAtMs) ? builtAtMs : undefined),
        lastSyncedAt
      );
    }

    const { removedGroupIds, dirty } = reconcileOutageStarts(
      outageStarts,
      observations,
      observedAt,
      { skipGc: true }
    );

    if (dirty || lastSyncedAt === 0) {
      await saveOutageStarts(userId, outageStarts, removedGroupIds, observedAt);
    }

    usersChecked++;
    receivedGroupsObserved += observations.length;
  }

  return {
    usersChecked,
    usersSkippedRecent,
    receivedGroupsObserved,
    rateLimited,
  };
}
