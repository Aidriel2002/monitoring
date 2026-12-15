export interface MonitoringAccessAccount {
  userId: string;
  adminUserId: string;
  email: string;
  accountName: string;
  projectIds: number[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MonitoringAccessState {
  accounts: MonitoringAccessAccount[];
}

export interface MonitoringProjectOption {
  groupId: number;
  name: string;
  credentialName: string;
  province: string;
  isShared: boolean;
  tenantName?: string;
  deviceCount?: number;
}

export interface MonitoringProjectFolderOption {
  key: string;
  name: string;
  credentialName: string;
  siteIds: number[];
}

export function normalizeProjectIdList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    const num = Number(item);
    if (!Number.isFinite(num) || num <= 0) continue;
    const intVal = Math.trunc(num);
    if (!seen.has(intVal)) {
      seen.add(intVal);
      out.push(intVal);
    }
  }
  return out;
}
