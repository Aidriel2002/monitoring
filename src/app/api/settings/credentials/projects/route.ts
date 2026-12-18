import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { requireAdminAccess } from "@/lib/auth-access";
import { cacheClear } from "@/lib/cache";
import { durableClear } from "@/lib/dashboard-cache";
import {
  expandSelectionToLeaves,
  fetchProjectTree,
  getReceivedProjects,
  RuijieCredentials,
} from "@/lib/ruijie";
import {
  CachedSharedProject,
  mapSharedProjects,
  parseProjectsCache,
  ProjectsCache,
} from "@/lib/projects-cache";
import {
  loadOmadaCredentialMap,
  loadOmadaSitesCache,
  saveOmadaSelectedSites,
} from "@/lib/credential-omada-store";
import { getOmadaSites, OmadaCredentials } from "@/lib/omada";

// GET: List available projects (Ruijie owned/shared + TP-Link Omada sites) for a credential
export async function GET(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const { searchParams } = new URL(request.url);
    const credentialId = searchParams.get("credentialId");

    if (!credentialId) {
      return NextResponse.json(
        { error: "credentialId is required" },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServiceRole();
    const { data: cred, error: credError } = await supabase
      .from("api_credentials")
      .select("*")
      .eq("id", credentialId)
      .eq("user_id", user.id)
      .single();

    if (credError || !cred) {
      return NextResponse.json({ error: "Credential not found" }, { status: 404 });
    }

    const hasRuijie = Boolean(
      String(cred.app_id || "").trim() && String(cred.secret || "").trim()
    );
    const omadaMap = await loadOmadaCredentialMap(user.id, [credentialId]);
    const omadaCfg = omadaMap.get(credentialId);
    const hasOmada = Boolean(
      omadaCfg?.omadaClientId && omadaCfg?.omadaClientSecret
    );

    let projects: ProjectsCache["projects"] = [];
    let tree: ProjectsCache["tree"] = [];
    let selectedGroupIds: number[] | null = null;
    let sharedProjects: CachedSharedProject[] = [];
    let selectedReceivedGroupIds: number[] | null = null;
    let fetchedAt = 0;

    if (hasRuijie) {
      const credentials: RuijieCredentials = {
        appId: cred.app_id,
        secret: cred.secret,
        bootstrapToken: cred.bootstrap_token || undefined,
        baseUrl: cred.base_url || undefined,
      };

      const cache = parseProjectsCache(
        (cred as { projects_cache?: unknown }).projects_cache
      );

      if (cache) {
        projects = cache.projects;
        tree = cache.tree;
        selectedGroupIds = expandSelectionToLeaves(
          cache.tree,
          cred.selected_group_ids as number[] | null
        );
        sharedProjects = cache.sharedProjects;
        selectedReceivedGroupIds =
          (cred.selected_received_group_ids as number[] | null) ?? null;
        fetchedAt = cache.fetchedAt;
      } else {
        const fetched = await fetchProjectTree(credentials);
        tree = fetched.tree;
        projects = fetched.flat.map((p) => ({
          groupId: p.groupId,
          name: p.name,
          type: p.type,
          description: p.description,
          latitude: p.latitude,
          longitude: p.longitude,
        }));

        try {
          const received = await getReceivedProjects(credentials);
          sharedProjects = mapSharedProjects(received);
        } catch {
          // Shared list may be denied — owned projects still return.
        }

        fetchedAt = Date.now();
        const built: ProjectsCache = {
          fetchedAt,
          projects,
          tree,
          sharedProjects,
        };
        try {
          await supabase
            .from("api_credentials")
            .update({ projects_cache: built })
            .eq("id", credentialId)
            .eq("user_id", user.id);
        } catch {
          // Non-fatal cache write
        }

        selectedGroupIds = expandSelectionToLeaves(
          tree,
          cred.selected_group_ids as number[] | null
        );
        selectedReceivedGroupIds =
          (cred.selected_received_group_ids as number[] | null) ?? null;
      }
    }

    let omadaSites: Array<{
      siteKey: string;
      siteId: string;
      omadacId: string;
      orgName?: string;
      name: string;
      region?: string;
      groupId: number;
    }> = [];

    if (hasOmada && omadaCfg) {
      const cachedOmada = (await loadOmadaSitesCache([credentialId])).get(
        credentialId
      );
      if (cachedOmada && cachedOmada.length > 0) {
        omadaSites = cachedOmada.map((s) => ({
          siteKey: `${s.omadacId}:${s.siteId}`,
          siteId: s.siteId,
          omadacId: s.omadacId,
          orgName: s.orgName,
          name: s.name,
          region: s.region,
          groupId: s.groupId,
        }));
      } else {
        const omadaCreds: OmadaCredentials = {
          clientId: omadaCfg.omadaClientId,
          clientSecret: omadaCfg.omadaClientSecret,
          baseUrl: omadaCfg.omadaBaseUrl,
          omadacId: omadaCfg.omadaOmadacId,
          credentialId,
        };
        const liveOmada = await getOmadaSites(omadaCreds);
        omadaSites = liveOmada.map((s) => ({
          siteKey: s.siteKey,
          siteId: s.siteId,
          omadacId: s.omadacId,
          orgName: s.orgName,
          name: s.name,
          region: s.region,
          groupId: s.groupId,
        }));
      }
    }

    return NextResponse.json({
      hasRuijie,
      hasOmada,
      projects,
      tree,
      selectedGroupIds,
      sharedProjects,
      selectedReceivedGroupIds,
      omadaSites,
      selectedOmadaSiteIds: omadaCfg?.selectedOmadaSiteIds ?? null,
      fetchedAt,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to fetch projects" },
      { status: 500 }
    );
  }
}

// POST: Save selected project IDs for a credential (Ruijie + Omada)
export async function POST(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const body = await request.json();
    const { credentialId, selectedGroupIds } = body;
    const hasGroupSel = Object.prototype.hasOwnProperty.call(
      body,
      "selectedGroupIds"
    );
    const hasReceivedSel = Object.prototype.hasOwnProperty.call(
      body,
      "selectedReceivedGroupIds"
    );
    const hasOmadaSel = Object.prototype.hasOwnProperty.call(
      body,
      "selectedOmadaSiteIds"
    );
    const selectedReceivedGroupIds = body.selectedReceivedGroupIds as
      | number[]
      | null
      | undefined;
    const selectedOmadaSiteIds = body.selectedOmadaSiteIds as
      | string[]
      | null
      | undefined;

    if (!credentialId) {
      return NextResponse.json(
        { error: "credentialId is required" },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServiceRole();
    const { data: cred, error: credError } = await supabase
      .from("api_credentials")
      .select("*")
      .eq("id", credentialId)
      .eq("user_id", user.id)
      .single();

    if (credError || !cred) {
      return NextResponse.json({ error: "Credential not found" }, { status: 404 });
    }

    const hasRuijie = Boolean(
      String(cred.app_id || "").trim() && String(cred.secret || "").trim()
    );

    const update: Record<string, unknown> = {};

    if (hasRuijie && hasGroupSel) {
      const credentials: RuijieCredentials = {
        appId: cred.app_id,
        secret: cred.secret,
        bootstrapToken: cred.bootstrap_token || undefined,
        baseUrl: cred.base_url || undefined,
      };
      const cache = parseProjectsCache(
        (cred as { projects_cache?: unknown }).projects_cache
      );
      const tree = cache
        ? cache.tree
        : (await fetchProjectTree(credentials)).tree;
      const normalized =
        selectedGroupIds === null || selectedGroupIds === undefined
          ? null
          : expandSelectionToLeaves(tree, selectedGroupIds as number[] | null);
      update.selected_group_ids = normalized;

      if (hasReceivedSel) {
        let normalizedReceived: number[] | null = null;
        if (
          selectedReceivedGroupIds === null ||
          selectedReceivedGroupIds === undefined
        ) {
          normalizedReceived = null;
        } else {
          try {
            const valid = new Set(
              cache
                ? cache.sharedProjects.map((p) => p.groupId)
                : (await getReceivedProjects(credentials)).map(
                    (rp) => rp.groupId
                  )
            );
            const requested = Array.isArray(selectedReceivedGroupIds)
              ? selectedReceivedGroupIds
              : [];
            const filtered = requested.filter((id) => valid.has(id));
            if (filtered.length === 0) {
              normalizedReceived = [];
            } else if (filtered.length >= valid.size) {
              normalizedReceived = null;
            } else {
              normalizedReceived = filtered;
            }
          } catch {
            normalizedReceived = Array.isArray(selectedReceivedGroupIds)
              ? selectedReceivedGroupIds
              : [];
          }
        }
        update.selected_received_group_ids = normalizedReceived;
      }
    }

    if (Object.keys(update).length > 0) {
      const { error } = await supabase
        .from("api_credentials")
        .update(update)
        .eq("id", credentialId)
        .eq("user_id", user.id);

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
    }

    if (hasOmadaSel) {
      await saveOmadaSelectedSites(
        user.id,
        credentialId,
        selectedOmadaSiteIds ?? null
      );
    }

    cacheClear(`dashboard:${user.id}`);
    cacheClear(`active-creds:v1:${user.id}`);
    cacheClear(`projects-cache:v1:${credentialId}`);
    cacheClear(`contacts:v1:${user.id}`);
    await durableClear(user.id);

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to save" },
      { status: 500 }
    );
  }
}
