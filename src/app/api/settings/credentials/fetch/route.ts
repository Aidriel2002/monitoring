import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { requireAdminAccess } from "@/lib/auth-access";
import {
  fetchProjectTree,
  getRateLimitStatus,
  getReceivedProjects,
  isRateLimitError,
  refreshCredentialInventory,
  RuijieCredentials,
} from "@/lib/ruijie";
import { mapSharedProjects, ProjectsCache } from "@/lib/projects-cache";
import { loadOmadaCredentialMap } from "@/lib/credential-omada-store";
import {
  getOmadaSitesWithDevices,
  invalidateOmadaCredentialCaches,
  OmadaCredentials,
} from "@/lib/omada";
import { cacheClear } from "@/lib/cache";
import { durableMarkStale } from "@/lib/dashboard-cache";
import { broadcastDashboardUpdate } from "@/lib/realtime";

/**
 * POST /api/settings/credentials/fetch
 * Body: { credentialId }
 *
 * Full inventory refresh for one project credential (Ruijie, TP-Link Omada,
 * or both): site tree/list, device membership, meta, and shared projects.
 */
export async function POST(request: NextRequest) {
  let credentials: RuijieCredentials | undefined;
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const { credentialId } = await request.json();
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
      return NextResponse.json(
        { error: "Credential not found" },
        { status: 404 }
      );
    }

    if (cred.is_active === false) {
      return NextResponse.json(
        { error: "Credential is disabled — enable it in Settings first." },
        { status: 400 }
      );
    }

    const hasRuijie = Boolean(
      String(cred.app_id || "").trim() && String(cred.secret || "").trim()
    );
    const omadaMap = await loadOmadaCredentialMap(user.id, [credentialId]);
    const omadaCfg = omadaMap.get(credentialId);
    const hasOmada = Boolean(
      omadaCfg?.omadaClientId && omadaCfg?.omadaClientSecret
    );

    if (!hasRuijie && !hasOmada) {
      return NextResponse.json(
        { error: "No Ruijie or TP-Link Omada API credentials configured." },
        { status: 400 }
      );
    }

    let totalProjects = 0;
    let totalDevices = 0;
    let receivedCount = 0;
    let ruijieResult:
      | { projectCount: number; deviceCount: number; receivedCount: number }
      | undefined;
    let omadaResult: { projectCount: number; deviceCount: number } | undefined;

    if (hasRuijie) {
      credentials = {
        appId: cred.app_id,
        secret: cred.secret,
        bootstrapToken: cred.bootstrap_token || undefined,
        baseUrl: cred.base_url || undefined,
      };

      const res = await refreshCredentialInventory(credentials);
      ruijieResult = res;
      totalProjects += res.projectCount;
      totalDevices += res.deviceCount;
      receivedCount += res.receivedCount;

      try {
        const { tree, flat } = await fetchProjectTree(credentials);
        const received = await getReceivedProjects(credentials).catch(
          () => null
        );
        const built: ProjectsCache = {
          fetchedAt: Date.now(),
          projects: flat.map((p) => ({
            groupId: p.groupId,
            name: p.name,
            type: p.type,
            description: p.description,
            latitude: p.latitude,
            longitude: p.longitude,
          })),
          tree,
          sharedProjects: received ? mapSharedProjects(received) : [],
        };
        const { error: cacheError } = await supabase
          .from("api_credentials")
          .update({ projects_cache: built })
          .eq("id", credentialId)
          .eq("user_id", user.id);
        if (cacheError) {
          console.warn("projects_cache save failed:", cacheError.message);
        }
      } catch (e) {
        console.warn(
          "projects_cache save failed:",
          e instanceof Error ? e.message : e
        );
      }
    }

    if (hasOmada && omadaCfg) {
      const omadaCreds: OmadaCredentials = {
        clientId: omadaCfg.omadaClientId,
        clientSecret: omadaCfg.omadaClientSecret,
        baseUrl: omadaCfg.omadaBaseUrl,
        omadacId: omadaCfg.omadaOmadacId,
        credentialId,
      };
      invalidateOmadaCredentialCaches(omadaCreds);
      const inventories = await getOmadaSitesWithDevices(omadaCreds, {
        selectedSiteIds: omadaCfg.selectedOmadaSiteIds,
        force: true,
      });
      const devCount = inventories.reduce(
        (sum, item) => sum + item.devices.length,
        0
      );
      omadaResult = { projectCount: inventories.length, deviceCount: devCount };
      totalProjects += inventories.length;
      totalDevices += devCount;
    }

    cacheClear(`dashboard:${user.id}`);
    cacheClear(`active-creds:v1:${user.id}`);
    cacheClear(`projects-cache:v1:${credentialId}`);
    cacheClear(`contacts:v1:${user.id}`);
    await durableMarkStale(user.id);
    void broadcastDashboardUpdate(user.id, {});

    return NextResponse.json({
      ok: true,
      credentialId,
      projectCount: totalProjects,
      deviceCount: totalDevices,
      receivedCount,
      ruijie: ruijieResult,
      omada: omadaResult,
    });
  } catch (error) {
    if (isRateLimitError(error)) {
      const status = credentials ? getRateLimitStatus(credentials) : null;
      return NextResponse.json(
        {
          error:
            error instanceof Error ? error.message : "Ruijie rate limited",
          retryInSeconds: status?.retryInSeconds || 0,
        },
        { status: 429 }
      );
    }
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to fetch devices",
      },
      { status: 500 }
    );
  }
}
