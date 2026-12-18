import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { requireAdminAccess } from "@/lib/auth-access";
import { cacheClear } from "@/lib/cache";
import { durableClear, durableMarkStale } from "@/lib/dashboard-cache";
import {
  expandSelectionToLeaves,
  fetchProjectTree,
  getRateLimitStatus,
  invalidateCredentialCaches,
} from "@/lib/ruijie";
import { parseProjectsCache } from "@/lib/projects-cache";
import {
  clearOmadaCredentialCache,
  DEFAULT_OMADA_BASE_URL,
  loadOmadaCredentialMap,
  OmadaCredentialConfig,
  saveOmadaCredentialConfig,
  validateOmadaBaseUrl,
} from "@/lib/credential-omada-store";
import { invalidateOmadaCredentialCaches } from "@/lib/omada";

function hasRuijieConfig(row: {
  app_id?: string | null;
  secret?: string | null;
}): boolean {
  return Boolean(row.app_id?.trim() && row.secret?.trim());
}

function buildPublicCredential(
  cred: Record<string, unknown>,
  omada: OmadaCredentialConfig | undefined,
  extra?: Record<string, unknown>
) {
  const { secret, bootstrap_token, projects_cache, omada_client_secret, ...pub } =
    cred;
  void secret;
  void bootstrap_token;
  void projects_cache;
  void omada_client_secret;

  const hasRuijie = hasRuijieConfig({
    app_id: cred.app_id as string | null,
    secret: cred.secret as string | null,
  });
  const hasOmada = Boolean(
    omada?.omadaClientId?.trim() && omada?.omadaClientSecret?.trim()
  );

  return {
    ...pub,
    app_id: hasRuijie ? String(cred.app_id || "") : "",
    has_ruijie: hasRuijie,
    has_omada: hasOmada,
    omada_client_id: hasOmada ? omada?.omadaClientId || "" : "",
    omada_base_url: omada?.omadaBaseUrl || DEFAULT_OMADA_BASE_URL,
    omada_omadac_id: omada?.omadaOmadacId || "",
    selected_omada_site_ids: omada?.selectedOmadaSiteIds ?? null,
    ...extra,
  };
}

export async function GET(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const supabase = getSupabaseServiceRole();
    const { data, error } = await supabase
      .from("api_credentials")
      .select(
        "id, name, app_id, secret, bootstrap_token, base_url, is_active, created_at, selected_group_ids, selected_received_group_ids, projects_cache"
      )
      .eq("user_id", user.id)
      .order("created_at", { ascending: false });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const rows = (data || []) as Array<Record<string, unknown>>;
    const omadaMap = await loadOmadaCredentialMap(
      user.id,
      rows.map((r) => String(r.id))
    );

    // Expand legacy parent IDs → leaf IDs so the UI label/count matches the tree.
    const credentials = await Promise.all(
      rows.map(async (cred) => {
        const id = String(cred.id);
        const secret = String(cred.secret || "");
        const bootstrap_token = (cred.bootstrap_token as string | null) ?? null;
        const base_url = (cred.base_url as string | null) ?? null;
        const projects_cache = cred.projects_cache;
        const omada = omadaMap.get(id);
        const hasRuijie = hasRuijieConfig({
          app_id: String(cred.app_id || ""),
          secret,
        });

        const limit = hasRuijie
          ? getRateLimitStatus({
              appId: String(cred.app_id || ""),
              secret,
              bootstrapToken: bootstrap_token || undefined,
              baseUrl: base_url || undefined,
            })
          : { limited: false, retryInSeconds: 0 };

        const rateLimit = {
          rate_limited_until: limit.limited
            ? Date.now() + limit.retryInSeconds * 1000
            : 0,
        };

        if (
          !hasRuijie ||
          cred.selected_group_ids === null ||
          cred.selected_group_ids === undefined ||
          cred.is_active === false
        ) {
          return buildPublicCredential(cred, omada, rateLimit);
        }

        try {
          const cachedTree = parseProjectsCache(projects_cache)?.tree;
          const { tree } = cachedTree
            ? { tree: cachedTree }
            : await fetchProjectTree({
                appId: String(cred.app_id || ""),
                secret,
                bootstrapToken: bootstrap_token || undefined,
                baseUrl: base_url || undefined,
              });
          return buildPublicCredential(cred, omada, {
            ...rateLimit,
            selected_group_ids: expandSelectionToLeaves(
              tree,
              cred.selected_group_ids as number[] | null
            ),
          });
        } catch {
          return buildPublicCredential(cred, omada, rateLimit);
        }
      })
    );

    return NextResponse.json({ credentials });
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const raw = await request.json();
    const name = typeof raw.name === "string" ? raw.name.trim() : "";

    const appId = typeof raw.appId === "string" ? raw.appId.trim() : "";
    const secret = typeof raw.secret === "string" ? raw.secret.trim() : "";
    const bootstrapToken =
      typeof raw.bootstrapToken === "string" ? raw.bootstrapToken.trim() : "";
    const baseUrl =
      typeof raw.baseUrl === "string" ? raw.baseUrl.trim().replace(/\/+$/, "") : "";

    const omadaClientId =
      typeof raw.omadaClientId === "string" ? raw.omadaClientId.trim() : "";
    const omadaClientSecret =
      typeof raw.omadaClientSecret === "string" ? raw.omadaClientSecret.trim() : "";
    const omadaBaseUrlRaw =
      typeof raw.omadaBaseUrl === "string" ? raw.omadaBaseUrl.trim() : "";
    const omadaOmadacId =
      typeof raw.omadaOmadacId === "string" ? raw.omadaOmadacId.trim() : "";

    if (!name) {
      return NextResponse.json(
        { error: "Project Name is required" },
        { status: 400 }
      );
    }

    const ruijiePartial = Boolean(appId) !== Boolean(secret);
    if (ruijiePartial) {
      return NextResponse.json(
        {
          error:
            "For Ruijie API, provide both App ID and App Secret (or leave both blank if using Omada only).",
        },
        { status: 400 }
      );
    }

    const omadaPartial = Boolean(omadaClientId) !== Boolean(omadaClientSecret);
    if (omadaPartial) {
      return NextResponse.json(
        {
          error:
            "For TP-Link Omada API, provide both Client ID and Client Secret (or leave both blank if using Ruijie only).",
        },
        { status: 400 }
      );
    }

    const hasRuijie = Boolean(appId && secret);
    const hasOmada = Boolean(omadaClientId && omadaClientSecret);
    if (!hasRuijie && !hasOmada) {
      return NextResponse.json(
        {
          error:
            "Enter at least one API configuration: Ruijie Cloud API or TP-Link Omada Open API.",
        },
        { status: 400 }
      );
    }

    let omadaBaseUrl = DEFAULT_OMADA_BASE_URL;
    if (hasOmada || omadaBaseUrlRaw) {
      try {
        omadaBaseUrl = validateOmadaBaseUrl(omadaBaseUrlRaw);
      } catch (e) {
        return NextResponse.json(
          { error: e instanceof Error ? e.message : "Invalid Omada Base URL" },
          { status: 400 }
        );
      }
    }

    const supabase = getSupabaseServiceRole();
    const { data, error } = await supabase
      .from("api_credentials")
      .insert({
        user_id: user.id,
        name,
        app_id: appId || "",
        secret: secret || "",
        bootstrap_token: bootstrapToken || null,
        base_url: baseUrl || null,
      })
      .select(
        "id, name, app_id, secret, bootstrap_token, base_url, is_active, created_at, selected_group_ids, selected_received_group_ids"
      )
      .single();

    if (error || !data) {
      return NextResponse.json(
        { error: error?.message || "Failed to save credential" },
        { status: 500 }
      );
    }

    let savedOmada: OmadaCredentialConfig | undefined;
    if (hasOmada) {
      try {
        await saveOmadaCredentialConfig({
          credentialId: data.id as string,
          userId: user.id,
          omadaClientId,
          omadaClientSecret,
          omadaBaseUrl,
          omadaOmadacId: omadaOmadacId || null,
          selectedOmadaSiteIds: null,
        });
        savedOmada = {
          credentialId: data.id as string,
          userId: user.id,
          omadaClientId,
          omadaClientSecret,
          omadaBaseUrl,
          omadaOmadacId: omadaOmadacId || null,
          selectedOmadaSiteIds: null,
        };
      } catch (e) {
        // Roll back newly created row if Omada persistence failed.
        await supabase
          .from("api_credentials")
          .delete()
          .eq("id", data.id)
          .eq("user_id", user.id);
        return NextResponse.json(
          {
            error:
              e instanceof Error
                ? e.message
                : "Failed to save Omada configuration",
          },
          { status: 500 }
        );
      }
    }

    cacheClear(`dashboard:${user.id}`);
    cacheClear(`active-creds:v1:${user.id}`);
    cacheClear(`contacts:v1:${user.id}`);
    await durableMarkStale(user.id);

    return NextResponse.json({
      credential: buildPublicCredential(
        data as Record<string, unknown>,
        savedOmada
      ),
    });
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PUT(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const raw = await request.json();
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) {
      return NextResponse.json(
        { error: "Credential ID is required" },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServiceRole();
    const { data: existing, error: fetchErr } = await supabase
      .from("api_credentials")
      .select(
        "id, name, app_id, secret, bootstrap_token, base_url, is_active, created_at, selected_group_ids, selected_received_group_ids"
      )
      .eq("id", id)
      .eq("user_id", user.id)
      .single();

    if (fetchErr || !existing) {
      return NextResponse.json(
        { error: "Credential not found" },
        { status: 404 }
      );
    }

    const omadaMap = await loadOmadaCredentialMap(user.id, [id]);
    const existingOmada = omadaMap.get(id);

    const name =
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : String(existing.name || "");

    const clearRuijie = raw.clearRuijie === true;
    const clearOmada = raw.clearOmada === true;

    const existingAppId = String(existing.app_id || "").trim();
    const existingSecret = String(existing.secret || "").trim();
    const hadRuijie = Boolean(existingAppId && existingSecret);

    const nextAppId = clearRuijie
      ? ""
      : typeof raw.appId === "string"
        ? raw.appId.trim()
        : existingAppId;
    const suppliedSecret =
      typeof raw.secret === "string" ? raw.secret.trim() : "";
    const nextSecret = clearRuijie
      ? ""
      : suppliedSecret
        ? suppliedSecret
        : nextAppId && hadRuijie
          ? existingSecret
          : "";

    if (!clearRuijie && nextAppId && !nextSecret) {
      return NextResponse.json(
        { error: "Ruijie App Secret is required when adding a Ruijie App ID." },
        { status: 400 }
      );
    }
    if (!clearRuijie && !nextAppId && suppliedSecret) {
      return NextResponse.json(
        { error: "Ruijie App ID is required when setting a Ruijie App Secret." },
        { status: 400 }
      );
    }

    const nextBootstrap = clearRuijie
      ? null
      : typeof raw.bootstrapToken === "string"
        ? raw.bootstrapToken.trim() || null
        : (existing.bootstrap_token as string | null);
    const nextBaseUrl = clearRuijie
      ? null
      : typeof raw.baseUrl === "string"
        ? raw.baseUrl.trim().replace(/\/+$/, "") || null
        : (existing.base_url as string | null);

    const existingOmadaId = existingOmada?.omadaClientId || "";
    const existingOmadaSecret = existingOmada?.omadaClientSecret || "";
    const hadOmada = Boolean(existingOmadaId && existingOmadaSecret);

    const nextOmadaId = clearOmada
      ? ""
      : typeof raw.omadaClientId === "string"
        ? raw.omadaClientId.trim()
        : existingOmadaId;
    const suppliedOmadaSecret =
      typeof raw.omadaClientSecret === "string"
        ? raw.omadaClientSecret.trim()
        : "";
    const nextOmadaSecret = clearOmada
      ? ""
      : suppliedOmadaSecret
        ? suppliedOmadaSecret
        : nextOmadaId && hadOmada
          ? existingOmadaSecret
          : "";

    if (!clearOmada && nextOmadaId && !nextOmadaSecret) {
      return NextResponse.json(
        {
          error:
            "TP-Link Omada Client Secret is required when adding an Omada Client ID.",
        },
        { status: 400 }
      );
    }
    if (!clearOmada && !nextOmadaId && suppliedOmadaSecret) {
      return NextResponse.json(
        {
          error:
            "TP-Link Omada Client ID is required when setting an Omada Client Secret.",
        },
        { status: 400 }
      );
    }

    const willHaveRuijie = Boolean(nextAppId && nextSecret);
    const willHaveOmada = Boolean(nextOmadaId && nextOmadaSecret);
    if (!willHaveRuijie && !willHaveOmada) {
      return NextResponse.json(
        {
          error:
            "Project must keep at least one API configured (Ruijie or TP-Link Omada).",
        },
        { status: 400 }
      );
    }

    let nextOmadaBaseUrl =
      existingOmada?.omadaBaseUrl || DEFAULT_OMADA_BASE_URL;
    if (willHaveOmada) {
      try {
        nextOmadaBaseUrl = validateOmadaBaseUrl(
          typeof raw.omadaBaseUrl === "string"
            ? raw.omadaBaseUrl
            : existingOmada?.omadaBaseUrl
        );
      } catch (e) {
        return NextResponse.json(
          { error: e instanceof Error ? e.message : "Invalid Omada Base URL" },
          { status: 400 }
        );
      }
    }
    const nextOmadaOmadacId = clearOmada
      ? null
      : typeof raw.omadaOmadacId === "string"
        ? raw.omadaOmadacId.trim() || null
        : existingOmada?.omadaOmadacId ?? null;

    const { data: updated, error: updateErr } = await supabase
      .from("api_credentials")
      .update({
        name,
        app_id: nextAppId,
        secret: nextSecret,
        bootstrap_token: nextBootstrap,
        base_url: nextBaseUrl,
        ...(clearRuijie ? { projects_cache: null } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .eq("user_id", user.id)
      .select(
        "id, name, app_id, secret, bootstrap_token, base_url, is_active, created_at, selected_group_ids, selected_received_group_ids"
      )
      .single();

    if (updateErr || !updated) {
      return NextResponse.json(
        { error: updateErr?.message || "Failed to update credential" },
        { status: 500 }
      );
    }

    await saveOmadaCredentialConfig({
      credentialId: id,
      userId: user.id,
      omadaClientId: nextOmadaId,
      omadaClientSecret: nextOmadaSecret,
      omadaBaseUrl: nextOmadaBaseUrl,
      omadaOmadacId: nextOmadaOmadacId,
      selectedOmadaSiteIds: clearOmada
        ? null
        : existingOmada?.selectedOmadaSiteIds ?? null,
    });

    if (hadRuijie) {
      invalidateCredentialCaches({
        appId: existingAppId,
        secret: existingSecret,
        bootstrapToken: (existing.bootstrap_token as string | null) || undefined,
        baseUrl: (existing.base_url as string | null) || undefined,
      });
    }
    if (existingOmada) {
      invalidateOmadaCredentialCaches({
        clientId: existingOmada.omadaClientId,
        clientSecret: existingOmada.omadaClientSecret,
        baseUrl: existingOmada.omadaBaseUrl,
        omadacId: existingOmada.omadaOmadacId,
        credentialId: id,
      });
    }
    clearOmadaCredentialCache(id);

    cacheClear(`dashboard:${user.id}`);
    cacheClear(`active-creds:v1:${user.id}`);
    cacheClear(`projects-cache:v1:${id}`);
    cacheClear(`contacts:v1:${user.id}`);
    await durableClear(user.id);

    const savedOmada: OmadaCredentialConfig | undefined = willHaveOmada
      ? {
          credentialId: id,
          userId: user.id,
          omadaClientId: nextOmadaId,
          omadaClientSecret: nextOmadaSecret,
          omadaBaseUrl: nextOmadaBaseUrl,
          omadaOmadacId: nextOmadaOmadacId,
          selectedOmadaSiteIds: existingOmada?.selectedOmadaSiteIds ?? null,
        }
      : undefined;

    return NextResponse.json({
      credential: buildPublicCredential(
        updated as Record<string, unknown>,
        savedOmada
      ),
    });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const { id, isActive } = await request.json();

    if (!id || typeof isActive !== "boolean") {
      return NextResponse.json(
        { error: "id and isActive are required" },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServiceRole();
    const { data, error } = await supabase
      .from("api_credentials")
      .update({ is_active: isActive })
      .eq("id", id)
      .eq("user_id", user.id)
      .select("id, name, is_active")
      .single();

    if (error || !data) {
      return NextResponse.json(
        { error: error?.message || "Credential not found" },
        { status: 404 }
      );
    }

    cacheClear(`dashboard:${user.id}`);
    cacheClear(`active-creds:v1:${user.id}`);
    cacheClear(`projects-cache:v1:${id}`);
    await durableClear(user.id);

    return NextResponse.json({ success: true, isActive: data.is_active });
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "ID is required" }, { status: 400 });
    }

    const supabase = getSupabaseServiceRole();
    const { error } = await supabase
      .from("api_credentials")
      .delete()
      .eq("id", id)
      .eq("user_id", user.id);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    clearOmadaCredentialCache(id);
    await supabase.from("geo_cache").delete().eq("key", `omada-cred:v1:${id}`);
    await supabase.from("geo_cache").delete().eq("key", `omada-sites:v1:${id}`);

    cacheClear(`dashboard:${user.id}`);
    cacheClear(`active-creds:v1:${user.id}`);
    cacheClear(`projects-cache:v1:${id}`);
    cacheClear(`contacts:v1:${user.id}`);
    await durableClear(user.id);

    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
