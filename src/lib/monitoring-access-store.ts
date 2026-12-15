import { cacheClear, cacheGet, cacheSet } from "@/lib/cache";
import { diskGet, diskSet } from "@/lib/disk-cache";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  normalizeProjectIdList,
  type MonitoringAccessAccount,
  type MonitoringAccessState,
} from "@/lib/monitoring-access-types";

const ACCOUNTS_TABLE = "monitoring_access_accounts";
const FALLBACK_TABLE = "geo_cache";

/** Cache in memory for 5 minutes so dashboard polling produces minimal Supabase reads. */
const ACCESS_MEMORY_TTL_MS = 5 * 60 * 1000;

function adminMemKey(adminUserId: string): string {
  return `monitoring-access:v1:${adminUserId}`;
}

function viewerLookupMemKey(userId: string): string {
  return `monitoring-viewer:v1:${userId}`;
}

function isMissingTableError(
  error: { code?: string; message?: string } | null
): boolean {
  if (!error) return false;
  if (error.code === "PGRST205" || error.code === "42P01") return true;
  const msg = (error.message || "").toLowerCase();
  return msg.includes("could not find the table") || msg.includes("does not exist");
}

function mapAccountRow(raw: Record<string, unknown>): MonitoringAccessAccount {
  return {
    userId: String(raw.user_id || raw.userId || ""),
    adminUserId: String(raw.admin_user_id || raw.adminUserId || ""),
    email: String(raw.email || "").trim().toLowerCase(),
    accountName: String(raw.account_name || raw.accountName || "").trim(),
    projectIds: normalizeProjectIdList(raw.project_ids ?? raw.projectIds),
    isActive: (raw.is_active ?? raw.isActive) !== false,
    createdAt: String(
      raw.created_at || raw.createdAt || new Date().toISOString()
    ),
    updatedAt: String(
      raw.updated_at || raw.updatedAt || new Date().toISOString()
    ),
  };
}

function normalizeState(raw: unknown): MonitoringAccessState {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<
    string,
    unknown
  >;
  const accounts = Array.isArray(obj.accounts)
    ? obj.accounts
        .map((a) =>
          mapAccountRow(
            (a && typeof a === "object" ? a : {}) as Record<string, unknown>
          )
        )
        .filter((a) => a.userId && a.email)
    : [];
  return { accounts };
}

function cacheState(adminUserId: string, state: MonitoringAccessState): void {
  cacheSet(adminMemKey(adminUserId), state, ACCESS_MEMORY_TTL_MS);
  diskSet(adminMemKey(adminUserId), state);
  for (const acc of state.accounts) {
    cacheSet(viewerLookupMemKey(acc.userId), acc, ACCESS_MEMORY_TTL_MS);
  }
}

async function loadFallbackState(
  adminUserId: string
): Promise<MonitoringAccessState> {
  const sb = getSupabaseServiceRole();
  const { data } = await sb
    .from(FALLBACK_TABLE)
    .select("value")
    .eq("key", adminMemKey(adminUserId))
    .maybeSingle();
  return normalizeState(data?.value);
}

async function saveFallbackState(
  adminUserId: string,
  state: MonitoringAccessState
): Promise<void> {
  const sb = getSupabaseServiceRole();
  const now = new Date().toISOString();
  const { error } = await sb.from(FALLBACK_TABLE).upsert(
    {
      key: adminMemKey(adminUserId),
      value: state,
      stored_at: now,
    },
    { onConflict: "key" }
  );
  if (error) {
    throw new Error(`Failed to save monitoring access: ${error.message}`);
  }
  for (const acc of state.accounts) {
    await sb.from(FALLBACK_TABLE).upsert(
      {
        key: viewerLookupMemKey(acc.userId),
        value: acc,
        stored_at: now,
      },
      { onConflict: "key" }
    );
  }
}

export function clearMonitoringAccessCache(
  adminUserId: string,
  viewerUserIds: string[] = []
): void {
  cacheClear(adminMemKey(adminUserId));
  for (const uid of viewerUserIds) {
    cacheClear(viewerLookupMemKey(uid));
  }
}

export async function loadMonitoringAccessState(
  adminUserId: string,
  options?: { force?: boolean }
): Promise<MonitoringAccessState> {
  if (!options?.force) {
    const mem = cacheGet<MonitoringAccessState>(adminMemKey(adminUserId));
    if (mem) return mem;

    const disk = diskGet<MonitoringAccessState>(adminMemKey(adminUserId));
    if (disk) {
      const normalized = normalizeState(disk);
      cacheState(adminUserId, normalized);
      return normalized;
    }
  }

  const sb = getSupabaseServiceRole();
  const { data, error } = await sb
    .from(ACCOUNTS_TABLE)
    .select("*")
    .eq("admin_user_id", adminUserId)
    .order("created_at", { ascending: true });

  let state: MonitoringAccessState;
  if (!error) {
    state = {
      accounts: (data || []).map((r) =>
        mapAccountRow(r as Record<string, unknown>)
      ),
    };
  } else if (isMissingTableError(error)) {
    state = await loadFallbackState(adminUserId);
  } else {
    console.warn("[monitoring-access-store] load error:", error.message);
    state = { accounts: [] };
  }

  cacheState(adminUserId, state);
  return state;
}

export async function findMonitoringAccountByUserId(
  userId: string,
  options?: { force?: boolean; adminUserIdHint?: string }
): Promise<MonitoringAccessAccount | null> {
  const key = viewerLookupMemKey(userId);
  if (!options?.force) {
    const cached = cacheGet<{ account: MonitoringAccessAccount | null } | MonitoringAccessAccount>(
      key
    );
    if (cached !== undefined) {
      return cached && typeof cached === "object" && "account" in cached
        ? cached.account
        : (cached as MonitoringAccessAccount);
    }
  }

  const missingTableKey = "monitoring-access:missing-table";
  const sb = getSupabaseServiceRole();
  const tableMissing = !options?.force && cacheGet<boolean>(missingTableKey) === true;

  if (!tableMissing) {
    const { data, error } = await sb
      .from(ACCOUNTS_TABLE)
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();

    if (!error) {
      if (!data) {
        cacheSet(key, { account: null }, ACCESS_MEMORY_TTL_MS);
        return null;
      }
      const mapped = mapAccountRow(data as Record<string, unknown>);
      cacheSet(key, { account: mapped }, ACCESS_MEMORY_TTL_MS);
      return mapped;
    }

    if (!isMissingTableError(error)) {
      console.warn("[monitoring-access-store] lookup error:", error.message);
      return null;
    }
    cacheSet(missingTableKey, true, 15 * 60_000);
  }

  if (options?.adminUserIdHint) {
    const state = await loadMonitoringAccessState(options.adminUserIdHint, {
      force: options.force,
    });
    const found = state.accounts.find((a) => a.userId === userId) || null;
    cacheSet(key, { account: found }, ACCESS_MEMORY_TTL_MS);
    return found;
  }
  const { data: fb } = await sb
    .from(FALLBACK_TABLE)
    .select("value")
    .eq("key", key)
    .maybeSingle();
  if (!fb?.value || typeof fb.value !== "object") {
    cacheSet(key, { account: null }, ACCESS_MEMORY_TTL_MS);
    return null;
  }
  const mapped = mapAccountRow(fb.value as Record<string, unknown>);
  if (!mapped.userId) {
    cacheSet(key, { account: null }, ACCESS_MEMORY_TTL_MS);
    return null;
  }
  cacheSet(key, { account: mapped }, ACCESS_MEMORY_TTL_MS);
  return mapped;
}

export async function upsertMonitoringAccount(
  adminUserId: string,
  input: {
    userId: string;
    email: string;
    accountName: string;
    projectIds: number[];
    isActive?: boolean;
  }
): Promise<MonitoringAccessState> {
  const now = new Date().toISOString();
  const email = input.email.trim().toLowerCase();
  const accountName = input.accountName.trim();
  const projectIds = normalizeProjectIdList(input.projectIds);
  const isActive = input.isActive !== false;

  if (!accountName) throw new Error("Account name is required.");
  if (!email) throw new Error("Email address is required.");

  const sb = getSupabaseServiceRole();
  const { error } = await sb.from(ACCOUNTS_TABLE).upsert(
    {
      user_id: input.userId,
      admin_user_id: adminUserId,
      email,
      account_name: accountName,
      project_ids: projectIds,
      is_active: isActive,
      updated_at: now,
    },
    { onConflict: "user_id" }
  );

  if (error) {
    if (!isMissingTableError(error)) {
      throw new Error(`Failed to save monitoring account: ${error.message}`);
    }
    const fb = await loadFallbackState(adminUserId);
    const idx = fb.accounts.findIndex((a) => a.userId === input.userId);
    const nextAcc: MonitoringAccessAccount = {
      userId: input.userId,
      adminUserId,
      email,
      accountName,
      projectIds,
      isActive,
      createdAt: idx >= 0 ? fb.accounts[idx].createdAt : now,
      updatedAt: now,
    };
    const accounts = [...fb.accounts];
    if (idx >= 0) accounts[idx] = nextAcc;
    else accounts.push(nextAcc);
    await saveFallbackState(adminUserId, { accounts });
  }

  clearMonitoringAccessCache(adminUserId, [input.userId]);
  return loadMonitoringAccessState(adminUserId, { force: true });
}

export async function removeMonitoringAccount(
  adminUserId: string,
  viewerUserId: string
): Promise<MonitoringAccessState> {
  const sb = getSupabaseServiceRole();
  const { error } = await sb
    .from(ACCOUNTS_TABLE)
    .delete()
    .eq("user_id", viewerUserId)
    .eq("admin_user_id", adminUserId);

  if (error) {
    if (!isMissingTableError(error)) {
      throw new Error(`Failed to remove monitoring account: ${error.message}`);
    }
    const fb = await loadFallbackState(adminUserId);
    const accounts = fb.accounts.filter((a) => a.userId !== viewerUserId);
    await saveFallbackState(adminUserId, { accounts });
    await sb
      .from(FALLBACK_TABLE)
      .delete()
      .eq("key", viewerLookupMemKey(viewerUserId));
  }

  clearMonitoringAccessCache(adminUserId, [viewerUserId]);
  return loadMonitoringAccessState(adminUserId, { force: true });
}
