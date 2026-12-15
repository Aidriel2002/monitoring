export type UserRole = "admin" | "branch" | "monitoring";

export interface CartrackVehicleGroup {
  id: string;
  adminUserId: string;
  name: string;
  description: string;
  vehicleKeys: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CartrackBranchAccount {
  userId: string;
  adminUserId: string;
  email: string;
  branchName: string;
  groupIds: string[];
  vehicleKeys: string[];
  canMarkServiced: boolean;
  canEditVehicles: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CartrackAccessState {
  groups: CartrackVehicleGroup[];
  accounts: CartrackBranchAccount[];
}

export interface SessionAccessInfo {
  role: UserRole;
  adminUserId: string;
  branchName: string | null;
  canMarkServiced: boolean;
  canEditVehicles: boolean;
  isActive: boolean;
  allowedGroupIds: string[];
  allowedGroupNames: string[];
  allowedVehicleKeys: string[];
  allowedProjectIds: number[];
}

export function normalizeVehicleKeyList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().toUpperCase();
    if (!trimmed) continue;
    // Preserve exact cartrack:<id> prefix casing if lowercase cartrack:
    const normalized =
      trimmed.startsWith("CARTRACK:") ? `cartrack:${trimmed.slice(9)}` : trimmed;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function normalizeStringIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function computeAllowedVehicleKeys(
  account: Pick<CartrackBranchAccount, "groupIds" | "vehicleKeys">,
  groups: CartrackVehicleGroup[]
): string[] {
  const groupMap = new Map(groups.map((g) => [g.id, g]));
  const allowed = new Set<string>(normalizeVehicleKeyList(account.vehicleKeys));
  for (const gid of normalizeStringIdList(account.groupIds)) {
    const grp = groupMap.get(gid);
    if (!grp) continue;
    for (const vk of grp.vehicleKeys) {
      allowed.add(vk);
    }
  }
  return [...allowed];
}
