import { NextRequest, NextResponse } from "next/server";
import { cacheGet } from "@/lib/cache";
import { durableLoad } from "@/lib/dashboard-cache";
import { inferRegion10Province } from "@/lib/geo";
import {
  getSupabaseAuthAdminClient,
  requireAdminAccess,
} from "@/lib/auth-access";
import {
  loadMonitoringAccessState,
  removeMonitoringAccount,
  upsertMonitoringAccount,
} from "@/lib/monitoring-access-store";
import {
  normalizeProjectIdList,
  type MonitoringProjectFolderOption,
  type MonitoringProjectOption,
} from "@/lib/monitoring-access-types";
import { parseProjectsCache } from "@/lib/projects-cache";
import {
  loadOmadaCredentialMap,
  loadOmadaSitesCache,
} from "@/lib/credential-omada-store";
import { matchesSelectedOmadaSite } from "@/lib/omada";
import { expandSelectionToLeaves, type ProjectTreeNode } from "@/lib/ruijie";
import { getSupabaseServiceRole } from "@/lib/supabase";

type DashboardCacheShape = {
  projects?: Array<{
    groupId: number;
    name: string;
    type?: string;
    province?: string | null;
    credentialId?: string | null;
    credentialName?: string | null;
    totalCount?: number;
  }>;
};

async function buildMonitoringProjectsCatalog(adminUserId: string): Promise<{
  projects: MonitoringProjectOption[];
  projectGroups: MonitoringProjectFolderOption[];
}> {
  const supabase = getSupabaseServiceRole();
  const projectMap = new Map<number, MonitoringProjectOption>();

  let dashboardProjects: DashboardCacheShape["projects"] = [];
  const cached = cacheGet<DashboardCacheShape>(`dashboard:${adminUserId}`);
  if (cached?.projects?.length) {
    dashboardProjects = cached.projects;
  } else {
    const durable = await durableLoad<DashboardCacheShape>(adminUserId);
    if (durable?.payload?.projects?.length) {
      dashboardProjects = durable.payload.projects;
    }
  }

  let credRows: Array<{
    id: string;
    name: string | null;
    is_active: boolean | null;
    selected_group_ids: number[] | null;
    selected_received_group_ids: number[] | null;
    projects_cache: unknown;
  }> = [];

  const withCache = await supabase
    .from("api_credentials")
    .select(
      "id, name, is_active, selected_group_ids, selected_received_group_ids, projects_cache"
    )
    .eq("user_id", adminUserId);
  if (!withCache.error) {
    credRows = withCache.data || [];
  } else {
    const namesOnly = await supabase
      .from("api_credentials")
      .select("id, name, is_active, selected_group_ids")
      .eq("user_id", adminUserId);
    credRows = (namesOnly.data || []).map((r) => ({
      id: r.id,
      name: r.name,
      is_active: r.is_active,
      selected_group_ids: (r.selected_group_ids as number[] | null) ?? null,
      selected_received_group_ids: null,
      projects_cache: null,
    }));
  }

  const activeCreds = credRows.filter((c) => c.is_active !== false);
  const activeCredById = new Map(activeCreds.map((c) => [c.id, c]));
  const activeCredIds = activeCreds.map((c) => c.id);

  // Use live dashboard projects first (already filtered by active credentials,
  // Settings -> Projects selections, and sites that actually have devices).
  const credsPresentInDashboard = new Set<string>();
  const credNamesPresentInDashboard = new Set<string>();

  for (const p of dashboardProjects || []) {
    if (!p.name || !Number.isFinite(p.groupId)) continue;
    if (typeof p.totalCount === "number" && p.totalCount <= 0) continue;
    if (p.credentialId && !activeCredById.has(p.credentialId)) continue;

    const credName =
      (p.credentialId && activeCredById.get(p.credentialId)?.name) ||
      p.credentialName ||
      "API Project";
    if (p.credentialId) credsPresentInDashboard.add(p.credentialId);
    credNamesPresentInDashboard.add(credName);

    const isShared = (p.type || "").toUpperCase() === "RECEIVED";
    projectMap.set(p.groupId, {
      groupId: p.groupId,
      name: p.name,
      credentialName: credName,
      province: p.province || inferRegion10Province(p.name) || "",
      isShared,
      deviceCount: typeof p.totalCount === "number" ? p.totalCount : undefined,
    });
  }

  // Fallback for active credentials not yet populated in dashboard cache:
  // strictly respect their saved Settings -> Projects selections.
  const [omadaCredMap, omadaSitesByCred] = await Promise.all([
    loadOmadaCredentialMap(adminUserId, activeCredIds),
    loadOmadaSitesCache(activeCredIds),
  ]);

  for (const cred of activeCreds) {
    const credName = (cred.name || "").trim() || "API Project";
    if (
      credsPresentInDashboard.has(cred.id) ||
      credNamesPresentInDashboard.has(credName)
    ) {
      continue;
    }

    const omadaCfg = omadaCredMap.get(cred.id);
    const omadaSel = omadaCfg?.selectedOmadaSiteIds;
    if (!(Array.isArray(omadaSel) && omadaSel.length === 0)) {
      for (const os of omadaSitesByCred.get(cred.id) || []) {
        if (
          !matchesSelectedOmadaSite(omadaSel, {
            omadacId: os.omadacId,
            siteId: os.siteId,
            siteKey: `${os.omadacId}:${os.siteId}`,
            groupId: os.groupId,
          })
        ) {
          continue;
        }
        if (!projectMap.has(os.groupId)) {
          projectMap.set(os.groupId, {
            groupId: os.groupId,
            name: os.name,
            credentialName: credName,
            province: inferRegion10Province(os.name) || os.region || "",
            isShared: false,
          });
        }
      }
    }

    const pc = parseProjectsCache(cred.projects_cache);
    if (!pc) continue;

    // Owned Ruijie sites filtered by selected_group_ids
    const ownedSel = cred.selected_group_ids;
    if (!(Array.isArray(ownedSel) && ownedSel.length === 0)) {
      const leafIds =
        ownedSel === null || ownedSel === undefined
          ? null
          : expandSelectionToLeaves(pc.tree as ProjectTreeNode[], ownedSel);
      const allowedSet = leafIds === null ? null : new Set(leafIds);
      for (const p of pc.projects || []) {
        if (allowedSet && !allowedSet.has(p.groupId)) continue;
        if (!projectMap.has(p.groupId)) {
          projectMap.set(p.groupId, {
            groupId: p.groupId,
            name: p.name,
            credentialName: credName,
            province: inferRegion10Province(p.name) || "",
            isShared: false,
          });
        }
      }
    }

    // Shared Ruijie sites filtered by selected_received_group_ids (with devices)
    const receivedSel = cred.selected_received_group_ids;
    if (!(Array.isArray(receivedSel) && receivedSel.length === 0)) {
      const allowedRec =
        receivedSel === null || receivedSel === undefined
          ? null
          : new Set(receivedSel);
      for (const sp of pc.sharedProjects || []) {
        if (allowedRec && !allowedRec.has(sp.groupId)) continue;
        if (typeof sp.totalCount === "number" && sp.totalCount <= 0) continue;
        const existing = projectMap.get(sp.groupId);
        if (existing) {
          existing.isShared = true;
          if (sp.tenantName) existing.tenantName = sp.tenantName;
          continue;
        }
        projectMap.set(sp.groupId, {
          groupId: sp.groupId,
          name: sp.name,
          credentialName: credName,
          province: inferRegion10Province(sp.name) || "",
          isShared: true,
          tenantName: sp.tenantName,
          deviceCount: sp.totalCount,
        });
      }
    }
  }

  // Build Quick-Add options cleanly: one entry per current active Project
  // (covering only its currently active/selected sites with devices), plus a
  // single Shared shortcut if shared sites are present across projects.
  const byCred = new Map<string, number[]>();
  const sharedIds: number[] = [];
  for (const p of projectMap.values()) {
    const credKey = p.credentialName || "API Project";
    const arr = byCred.get(credKey) || [];
    arr.push(p.groupId);
    byCred.set(credKey, arr);
    if (p.isShared) sharedIds.push(p.groupId);
  }

  const projectGroups: MonitoringProjectFolderOption[] = [];
  for (const [c, ids] of byCred) {
    if (ids.length === 0) continue;
    projectGroups.push({
      key: `cred:${c}`,
      name: c,
      credentialName: c,
      siteIds: ids,
    });
  }
  projectGroups.sort((a, b) => a.name.localeCompare(b.name));

  if (sharedIds.length > 0 && byCred.size > 1) {
    projectGroups.push({
      key: "shared:all",
      name: "All Ruijie Shared Projects",
      credentialName: "Shared",
      siteIds: sharedIds,
    });
  }

  const projects = [...projectMap.values()].sort(
    (a, b) =>
      Number(b.isShared) - Number(a.isShared) ||
      a.credentialName.localeCompare(b.credentialName) ||
      a.name.localeCompare(b.name)
  );

  return {
    projects,
    projectGroups,
  };
}

export async function GET(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;

    const [state, catalog] = await Promise.all([
      loadMonitoringAccessState(auth.user.id),
      buildMonitoringProjectsCatalog(auth.user.id),
    ]);

    return NextResponse.json({
      accounts: state.accounts,
      projects: catalog.projects,
      projectGroups: catalog.projectGroups,
    });
  } catch (error) {
    console.error("Error in GET /api/monitoring/access:", error);
    return NextResponse.json(
      { error: "Failed to load Monitoring access settings" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const adminUserId = auth.user.id;

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body) {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const action = typeof body.action === "string" ? body.action : "";

    if (action === "createAccount") {
      const email =
        typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const accountName =
        typeof body.accountName === "string" ? body.accountName.trim() : "";
      const projectIds = normalizeProjectIdList(body.projectIds);

      if (!accountName) {
        return NextResponse.json(
          { error: "Account or viewer name is required" },
          { status: 400 }
        );
      }
      if (!email || !email.includes("@")) {
        return NextResponse.json(
          { error: "A valid email address is required" },
          { status: 400 }
        );
      }
      if (password.length < 6) {
        return NextResponse.json(
          { error: "Password must be at least 6 characters" },
          { status: 400 }
        );
      }

      const supabaseAdmin = getSupabaseAuthAdminClient();
      const { data: created, error: createErr } =
        await supabaseAdmin.auth.admin.createUser({
          email,
          password,
          email_confirm: true,
          user_metadata: {
            full_name: accountName,
            account_name: accountName,
          },
          app_metadata: {
            role: "monitoring",
            admin_user_id: adminUserId,
          },
        });

      if (createErr || !created.user) {
        return NextResponse.json(
          {
            error:
              createErr?.message || "Failed to create monitoring user account",
          },
          { status: 400 }
        );
      }

      try {
        const state = await upsertMonitoringAccount(adminUserId, {
          userId: created.user.id,
          email,
          accountName,
          projectIds,
          isActive: true,
        });
        return NextResponse.json({
          ok: true,
          accounts: state.accounts,
        });
      } catch (dbErr) {
        await supabaseAdmin.auth.admin
          .deleteUser(created.user.id)
          .catch(() => {});
        throw dbErr;
      }
    }

    if (action === "updateAccount") {
      const userId =
        typeof body.userId === "string" ? body.userId.trim() : "";
      if (!userId) {
        return NextResponse.json(
          { error: "userId is required" },
          { status: 400 }
        );
      }

      const current = await loadMonitoringAccessState(adminUserId, {
        force: true,
      });
      const existingAcc = current.accounts.find((a) => a.userId === userId);
      if (!existingAcc) {
        return NextResponse.json(
          { error: "Monitoring account not found" },
          { status: 404 }
        );
      }

      const accountName =
        typeof body.accountName === "string" && body.accountName.trim()
          ? body.accountName.trim()
          : existingAcc.accountName;
      const projectIds = Array.isArray(body.projectIds)
        ? normalizeProjectIdList(body.projectIds)
        : existingAcc.projectIds;
      const isActive =
        body.isActive !== undefined
          ? Boolean(body.isActive)
          : existingAcc.isActive;
      const newPassword =
        typeof body.newPassword === "string" ? body.newPassword : "";

      if (newPassword && newPassword.length < 6) {
        return NextResponse.json(
          { error: "New password must be at least 6 characters" },
          { status: 400 }
        );
      }

      const supabaseAdmin = getSupabaseAuthAdminClient();
      const authUpdates: {
        password?: string;
        user_metadata?: Record<string, string>;
        app_metadata?: Record<string, string>;
      } = {
        user_metadata: {
          full_name: accountName,
          account_name: accountName,
        },
        app_metadata: {
          role: "monitoring",
          admin_user_id: adminUserId,
        },
      };
      if (newPassword) authUpdates.password = newPassword;

      const { error: updateErr } =
        await supabaseAdmin.auth.admin.updateUserById(userId, authUpdates);
      if (updateErr) {
        return NextResponse.json(
          { error: `Failed to update login account: ${updateErr.message}` },
          { status: 400 }
        );
      }

      const state = await upsertMonitoringAccount(adminUserId, {
        userId,
        email: existingAcc.email,
        accountName,
        projectIds,
        isActive,
      });
      return NextResponse.json({
        ok: true,
        accounts: state.accounts,
      });
    }

    if (action === "deleteAccount") {
      const userId =
        typeof body.userId === "string" ? body.userId.trim() : "";
      if (!userId) {
        return NextResponse.json(
          { error: "userId is required" },
          { status: 400 }
        );
      }

      const current = await loadMonitoringAccessState(adminUserId, {
        force: true,
      });
      const existingAcc = current.accounts.find((a) => a.userId === userId);
      if (!existingAcc) {
        return NextResponse.json(
          { error: "Monitoring account not found" },
          { status: 404 }
        );
      }

      const supabaseAdmin = getSupabaseAuthAdminClient();
      const { error: deleteAuthErr } =
        await supabaseAdmin.auth.admin.deleteUser(userId);
      if (deleteAuthErr) {
        const msg = deleteAuthErr.message.toLowerCase();
        if (!msg.includes("not found")) {
          return NextResponse.json(
            { error: `Failed to delete Auth account: ${deleteAuthErr.message}` },
            { status: 400 }
          );
        }
      }

      const state = await removeMonitoringAccount(adminUserId, userId);
      return NextResponse.json({
        ok: true,
        accounts: state.accounts,
      });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.error("Error in POST /api/monitoring/access:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Monitoring access operation failed",
      },
      { status: 500 }
    );
  }
}
