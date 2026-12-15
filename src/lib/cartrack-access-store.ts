import { randomUUID } from "node:crypto";
import { cacheClear, cacheGet, cacheSet } from "@/lib/cache";
import { diskGet, diskSet } from "@/lib/disk-cache";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  normalizeStringIdList,
  normalizeVehicleKeyList,
  type CartrackAccessState,
  type CartrackBranchAccount,
  type CartrackVehicleGroup,
} from "@/lib/cartrack-access-types";

const GROUPS_TABLE = "cartrack_vehicle_groups";
const ACCOUNTS_TABLE = "cartrack_branch_accounts";
const FALLBACK_TABLE = "geo_cache";

/** Cache in memory for 5 minutes so 15s polling generates near-zero Supabase reads. */
const ACCESS_MEMORY_TTL_MS = 5 * 60 * 1000;

function adminMemKey(adminUserId: string): string {
  return `cartrack-access:v1:${adminUserId}`;
}

function branchLookupMemKey(branchUserId: string): string {
  return `cartrack-branch-user:v1:${branchUserId}`;
}

function isMissingTableError(
  error: { code?: string; message?: string } | null
): boolean {
  if (!error) return false;
  if (error.code === "PGRST205" || error.code === "42P01") return true;
  const msg = (error.message || "").toLowerCase();
  return msg.includes("could not find the table") || msg.includes("does not exist");
}

function mapGroupRow(raw: Record<string, unknown>): CartrackVehicleGroup {
  return {
    id: String(raw.id || ""),
    adminUserId: String(raw.admin_user_id || raw.adminUserId || ""),
    name: String(raw.name || "").trim(),
    description: String(raw.description || "").trim(),
    vehicleKeys: normalizeVehicleKeyList(raw.vehicle_keys ?? raw.vehicleKeys),
    createdAt: String(raw.created_at || raw.createdAt || new Date().toISOString()),
    updatedAt: String(raw.updated_at || raw.updatedAt || new Date().toISOString()),
  };
}

function mapAccountRow(raw: Record<string, unknown>): CartrackBranchAccount {
  return {
    userId: String(raw.user_id || raw.userId || ""),
    adminUserId: String(raw.admin_user_id || raw.adminUserId || ""),
    email: String(raw.email || "").trim().toLowerCase(),
    branchName: String(raw.branch_name || raw.branchName || "").trim(),
    groupIds: normalizeStringIdList(raw.group_ids ?? raw.groupIds),
    vehicleKeys: normalizeVehicleKeyList(raw.vehicle_keys ?? raw.vehicleKeys),
    canMarkServiced: Boolean(raw.can_mark_serviced ?? raw.canMarkServiced),
    canEditVehicles: Boolean(raw.can_edit_vehicles ?? raw.canEditVehicles),
    isActive: (raw.is_active ?? raw.isActive) !== false,
    createdAt: String(raw.created_at || raw.createdAt || new Date().toISOString()),
    updatedAt: String(raw.updated_at || raw.updatedAt || new Date().toISOString()),
  };
}

function normalizeAccessState(raw: unknown): CartrackAccessState {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const groups = Array.isArray(obj.groups)
    ? obj.groups
        .map((g) => mapGroupRow((g && typeof g === "object" ? g : {}) as Record<string, unknown>))
        .filter((g) => g.id && g.name)
    : [];
  const accounts = Array.isArray(obj.accounts)
    ? obj.accounts
        .map((a) => mapAccountRow((a && typeof a === "object" ? a : {}) as Record<string, unknown>))
        .filter((a) => a.userId && a.email)
    : [];
  return { groups, accounts };
}

function cacheAccessState(adminUserId: string, state: CartrackAccessState): void {
  cacheSet(adminMemKey(adminUserId), state, ACCESS_MEMORY_TTL_MS);
  diskSet(adminMemKey(adminUserId), state);
  for (const acc of state.accounts) {
    cacheSet(branchLookupMemKey(acc.userId), acc, ACCESS_MEMORY_TTL_MS);
  }
}

async function loadFallbackState(adminUserId: string): Promise<CartrackAccessState> {
  const sb = getSupabaseServiceRole();
  const { data } = await sb
    .from(FALLBACK_TABLE)
    .select("value")
    .eq("key", adminMemKey(adminUserId))
    .maybeSingle();
  return normalizeAccessState(data?.value);
}

async function saveFallbackState(
  adminUserId: string,
  state: CartrackAccessState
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
    throw new Error(`Failed to save Cartrack access config: ${error.message}`);
  }
  for (const acc of state.accounts) {
    await sb.from(FALLBACK_TABLE).upsert(
      {
        key: branchLookupMemKey(acc.userId),
        value: acc,
        stored_at: now,
      },
      { onConflict: "key" }
    );
  }
}

export function clearCartrackAccessCache(
  adminUserId: string,
  branchUserIds: string[] = []
): void {
  cacheClear(adminMemKey(adminUserId));
  for (const uid of branchUserIds) {
    cacheClear(branchLookupMemKey(uid));
  }
}

/**
 * Load all Cartrack vehicle groups & branch accounts for an admin user.
 * Heavily cached in memory + disk so polling requests never stress Supabase.
 */
export async function loadCartrackAccessState(
  adminUserId: string,
  options?: { force?: boolean }
): Promise<CartrackAccessState> {
  if (!options?.force) {
    const mem = cacheGet<CartrackAccessState>(adminMemKey(adminUserId));
    if (mem) return mem;

    const disk = diskGet<CartrackAccessState>(adminMemKey(adminUserId));
    if (disk) {
      const normalized = normalizeAccessState(disk);
      cacheAccessState(adminUserId, normalized);
      return normalized;
    }
  }

  const sb = getSupabaseServiceRole();
  const [grpRes, accRes] = await Promise.all([
    sb
      .from(GROUPS_TABLE)
      .select("*")
      .eq("admin_user_id", adminUserId)
      .order("created_at", { ascending: true }),
    sb
      .from(ACCOUNTS_TABLE)
      .select("*")
      .eq("admin_user_id", adminUserId)
      .order("created_at", { ascending: true }),
  ]);

  let state: CartrackAccessState;
  if (!grpRes.error && !accRes.error) {
    state = {
      groups: (grpRes.data || []).map((r) => mapGroupRow(r as Record<string, unknown>)),
      accounts: (accRes.data || []).map((r) => mapAccountRow(r as Record<string, unknown>)),
    };
  } else if (isMissingTableError(grpRes.error) || isMissingTableError(accRes.error)) {
    state = await loadFallbackState(adminUserId);
  } else {
    console.warn(
      "[cartrack-access-store] load error:",
      grpRes.error?.message || accRes.error?.message
    );
    state = { groups: [], accounts: [] };
  }

  cacheAccessState(adminUserId, state);
  return state;
}

/**
 * Look up a branch user's access row by auth user ID.
 */
export async function findBranchAccountByUserId(
  userId: string,
  options?: { force?: boolean; adminUserIdHint?: string }
): Promise<CartrackBranchAccount | null> {
  const key = branchLookupMemKey(userId);
  if (!options?.force) {
    const cached = cacheGet<{ account: CartrackBranchAccount | null } | CartrackBranchAccount>(
      key
    );
    if (cached !== undefined) {
      return cached && typeof cached === "object" && "account" in cached
        ? cached.account
        : (cached as CartrackBranchAccount);
    }
  }

  const missingTableKey = "cartrack-access:missing-table";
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
      console.warn("[cartrack-access-store] branch lookup error:", error.message);
      return null;
    }
    cacheSet(missingTableKey, true, 15 * 60_000);
  }

  if (options?.adminUserIdHint) {
    const state = await loadCartrackAccessState(options.adminUserIdHint, { force: options.force });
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

export async function upsertVehicleGroup(
  adminUserId: string,
  input: {
    id?: string;
    name: string;
    description?: string;
    vehicleKeys: string[];
  }
): Promise<CartrackAccessState> {
  const now = new Date().toISOString();
  const name = input.name.trim();
  if (!name) throw new Error("Group name is required.");

  const description = (input.description || "").trim();
  const vehicleKeys = normalizeVehicleKeyList(input.vehicleKeys);
  const groupId = input.id?.trim() || randomUUID();

  const sb = getSupabaseServiceRole();
  const existing = await sb
    .from(GROUPS_TABLE)
    .select("id")
    .eq("id", groupId)
    .eq("admin_user_id", adminUserId)
    .maybeSingle();

  if (!existing.error) {
    if (existing.data) {
      const { error } = await sb
        .from(GROUPS_TABLE)
        .update({
          name,
          description,
          vehicle_keys: vehicleKeys,
          updated_at: now,
        })
        .eq("id", groupId)
        .eq("admin_user_id", adminUserId);
      if (error) throw new Error(`Failed to update vehicle group: ${error.message}`);
    } else {
      const { error } = await sb.from(GROUPS_TABLE).insert({
        id: groupId,
        admin_user_id: adminUserId,
        name,
        description,
        vehicle_keys: vehicleKeys,
        created_at: now,
        updated_at: now,
      });
      if (error) throw new Error(`Failed to create vehicle group: ${error.message}`);
    }
  } else if (isMissingTableError(existing.error)) {
    const state = await loadFallbackState(adminUserId);
    const idx = state.groups.findIndex((g) => g.id === groupId);
    const nextGroup: CartrackVehicleGroup = {
      id: groupId,
      adminUserId,
      name,
      description,
      vehicleKeys,
      createdAt: idx >= 0 ? state.groups[idx].createdAt : now,
      updatedAt: now,
    };
    const groups = [...state.groups];
    if (idx >= 0) groups[idx] = nextGroup;
    else groups.push(nextGroup);
    await saveFallbackState(adminUserId, { ...state, groups });
  } else {
    throw new Error(`Failed to save vehicle group: ${existing.error.message}`);
  }

  clearCartrackAccessCache(adminUserId);
  return loadCartrackAccessState(adminUserId, { force: true });
}

export async function deleteVehicleGroup(
  adminUserId: string,
  groupId: string
): Promise<CartrackAccessState> {
  const sb = getSupabaseServiceRole();
  const state = await loadCartrackAccessState(adminUserId, { force: true });
  const affectedUsers: string[] = [];

  // Remove groupId from any branch accounts referencing it
  for (const acc of state.accounts) {
    if (acc.groupIds.includes(groupId)) {
      affectedUsers.push(acc.userId);
    }
  }

  const { error } = await sb
    .from(GROUPS_TABLE)
    .delete()
    .eq("id", groupId)
    .eq("admin_user_id", adminUserId);

  if (!error) {
    const now = new Date().toISOString();
    for (const acc of state.accounts) {
      if (!acc.groupIds.includes(groupId)) continue;
      const nextGroupIds = acc.groupIds.filter((id) => id !== groupId);
      await sb
        .from(ACCOUNTS_TABLE)
        .update({ group_ids: nextGroupIds, updated_at: now })
        .eq("user_id", acc.userId)
        .eq("admin_user_id", adminUserId);
    }
  } else if (isMissingTableError(error)) {
    const fb = await loadFallbackState(adminUserId);
    const groups = fb.groups.filter((g) => g.id !== groupId);
    const accounts = fb.accounts.map((a) => ({
      ...a,
      groupIds: a.groupIds.filter((id) => id !== groupId),
      updatedAt: a.groupIds.includes(groupId) ? new Date().toISOString() : a.updatedAt,
    }));
    await saveFallbackState(adminUserId, { groups, accounts });
  } else {
    throw new Error(`Failed to delete vehicle group: ${error.message}`);
  }

  clearCartrackAccessCache(adminUserId, affectedUsers);
  return loadCartrackAccessState(adminUserId, { force: true });
}

export async function upsertBranchAccount(
  adminUserId: string,
  input: {
    userId: string;
    email: string;
    branchName: string;
    groupIds: string[];
    vehicleKeys?: string[];
    canMarkServiced?: boolean;
    canEditVehicles?: boolean;
    isActive?: boolean;
  }
): Promise<CartrackAccessState> {
  const now = new Date().toISOString();
  const state = await loadCartrackAccessState(adminUserId, { force: true });
  const validGroupIds = new Set(state.groups.map((g) => g.id));
  const groupIds = normalizeStringIdList(input.groupIds).filter((id) =>
    validGroupIds.has(id)
  );
  const vehicleKeys = normalizeVehicleKeyList(input.vehicleKeys || []);
  const email = input.email.trim().toLowerCase();
  const branchName = input.branchName.trim();
  const canMarkServiced = Boolean(input.canMarkServiced);
  const canEditVehicles = Boolean(input.canEditVehicles);
  const isActive = input.isActive !== false;

  if (!branchName) throw new Error("Branch or user name is required.");
  if (!email) throw new Error("Email address is required.");

  const sb = getSupabaseServiceRole();
  const { error } = await sb.from(ACCOUNTS_TABLE).upsert(
    {
      user_id: input.userId,
      admin_user_id: adminUserId,
      email,
      branch_name: branchName,
      group_ids: groupIds,
      vehicle_keys: vehicleKeys,
      can_mark_serviced: canMarkServiced,
      can_edit_vehicles: canEditVehicles,
      is_active: isActive,
      updated_at: now,
    },
    { onConflict: "user_id" }
  );

  if (error) {
    if (!isMissingTableError(error)) {
      throw new Error(`Failed to save branch account: ${error.message}`);
    }
    const fb = await loadFallbackState(adminUserId);
    const idx = fb.accounts.findIndex((a) => a.userId === input.userId);
    const nextAcc: CartrackBranchAccount = {
      userId: input.userId,
      adminUserId,
      email,
      branchName,
      groupIds,
      vehicleKeys,
      canMarkServiced,
      canEditVehicles,
      isActive,
      createdAt: idx >= 0 ? fb.accounts[idx].createdAt : now,
      updatedAt: now,
    };
    const accounts = [...fb.accounts];
    if (idx >= 0) accounts[idx] = nextAcc;
    else accounts.push(nextAcc);
    await saveFallbackState(adminUserId, { ...fb, accounts });
  }

  clearCartrackAccessCache(adminUserId, [input.userId]);
  return loadCartrackAccessState(adminUserId, { force: true });
}

export async function removeBranchAccount(
  adminUserId: string,
  branchUserId: string
): Promise<CartrackAccessState> {
  const sb = getSupabaseServiceRole();
  const { error } = await sb
    .from(ACCOUNTS_TABLE)
    .delete()
    .eq("user_id", branchUserId)
    .eq("admin_user_id", adminUserId);

  if (error) {
    if (!isMissingTableError(error)) {
      throw new Error(`Failed to remove branch account: ${error.message}`);
    }
    const fb = await loadFallbackState(adminUserId);
    const accounts = fb.accounts.filter((a) => a.userId !== branchUserId);
    await saveFallbackState(adminUserId, { ...fb, accounts });
    await sb
      .from(FALLBACK_TABLE)
      .delete()
      .eq("key", branchLookupMemKey(branchUserId));
  }

  clearCartrackAccessCache(adminUserId, [branchUserId]);
  return loadCartrackAccessState(adminUserId, { force: true });
}
