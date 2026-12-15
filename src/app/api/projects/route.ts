import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { requireAdminAccess } from "@/lib/auth-access";
import {
  getProjects,
  getRateLimitStatus,
  isRateLimitError,
  RuijieCredentials,
} from "@/lib/ruijie";
import { loadOmadaCredentialMap } from "@/lib/credential-omada-store";
import { testOmadaConnection } from "@/lib/omada";

export async function GET(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const { searchParams } = new URL(request.url);
    const credentialId = searchParams.get("credentialId");
    const isTest = searchParams.get("test") === "true";

    const supabase = getSupabaseServiceRole();

    let query = supabase
      .from("api_credentials")
      .select("*")
      .eq("user_id", user.id);

    if (credentialId) {
      query = query.eq("id", credentialId);
    }

    const { data: creds, error: credsError } = await query;

    if (credsError) {
      return NextResponse.json({ error: credsError.message }, { status: 500 });
    }

    if (credentialId && (creds || []).some((c) => c.is_active === false)) {
      return NextResponse.json(
        { error: "Credential is disabled — enable it in Settings first." },
        { status: 400 }
      );
    }

    const activeCreds = (creds || []).filter((c) => c.is_active !== false);

    if (activeCreds.length === 0) {
      return NextResponse.json({
        projects: [],
        message: "No credentials configured. Add credentials in Settings.",
      });
    }

    const omadaMap = await loadOmadaCredentialMap(
      user.id,
      activeCreds.map((c) => String(c.id))
    );

    const allProjects = [];
    const errors = [];

    for (const cred of activeCreds) {
      const hasRuijie = Boolean(
        String(cred.app_id || "").trim() && String(cred.secret || "").trim()
      );
      if (hasRuijie) {
        const credentials: RuijieCredentials = {
          appId: cred.app_id,
          secret: cred.secret,
          bootstrapToken: cred.bootstrap_token || undefined,
          baseUrl: cred.base_url || undefined,
        };
        try {
          const projects = await getProjects(credentials);
          allProjects.push(
            ...projects.map((p) => ({
              ...p,
              provider: "ruijie" as const,
              credentialId: cred.id,
              credentialName: cred.name,
            }))
          );
        } catch (error) {
          errors.push({
            provider: "ruijie",
            credentialId: cred.id,
            credentialName: cred.name,
            error: error instanceof Error ? error.message : "Ruijie test failed",
            rateLimited: isRateLimitError(error),
            retryInSeconds: getRateLimitStatus(credentials).retryInSeconds,
          });
        }
      }

      const omada = omadaMap.get(String(cred.id));
      if (omada?.omadaClientId && omada?.omadaClientSecret) {
        try {
          const res = await testOmadaConnection({
            clientId: omada.omadaClientId,
            clientSecret: omada.omadaClientSecret,
            baseUrl: omada.omadaBaseUrl,
            omadacId: omada.omadaOmadacId,
            credentialId: omada.credentialId,
          });
          allProjects.push(
            ...res.sites.map((s) => ({
              groupId: s.groupId,
              name: s.name,
              type: "OMADA",
              description: s.orgName,
              businessType: "OMADA",
              latitude: s.latitude,
              longitude: s.longitude,
              provider: "omada" as const,
              credentialId: cred.id,
              credentialName: cred.name,
            }))
          );
        } catch (error) {
          errors.push({
            provider: "omada",
            credentialId: cred.id,
            credentialName: cred.name,
            error: error instanceof Error ? error.message : "Omada test failed",
            rateLimited: false,
            retryInSeconds: 0,
          });
        }
      }
    }

    if (isTest) {
      if (errors.length > 0 && allProjects.length === 0) {
        const first = errors[0];
        return NextResponse.json(
          {
            error: errors.map((e) => `${e.provider.toUpperCase()}: ${e.error}`).join(" | "),
            retryInSeconds: first.rateLimited ? first.retryInSeconds : undefined,
          },
          { status: first.rateLimited ? 429 : 400 }
        );
      }
    }

    return NextResponse.json({
      projects: allProjects,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error" },
      { status: 500 }
    );
  }
}
