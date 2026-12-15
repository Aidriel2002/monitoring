import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { requireAdminAccess } from "@/lib/auth-access";
import { cacheClear } from "@/lib/cache";
import { invalidateDeviceStatus } from "@/lib/ruijie";
import { loadOmadaCredentialMap } from "@/lib/credential-omada-store";
import { invalidateOmadaDeviceStatus } from "@/lib/omada";

/**
 * Expires exactly the resources that share the status-cycle window,
 * so the next dashboard request measures a real refresh cycle.
 */
export async function GET(request: Request) {
  const auth = await requireAdminAccess(request);
  if (!auth.ok) return auth.response;

  const supabase = getSupabaseServiceRole();
  const { data: creds } = await supabase
    .from("api_credentials")
    .select("id, app_id, secret, bootstrap_token, base_url")
    .eq("user_id", auth.user.id);

  cacheClear("received:");
  cacheClear("warns:");
  cacheClear(`dashboard:${auth.user.id}`);

  const list = creds || [];
  for (const cred of list) {
    if (cred.app_id && cred.secret) {
      invalidateDeviceStatus({
        appId: cred.app_id,
        secret: cred.secret,
        bootstrapToken: cred.bootstrap_token || undefined,
        baseUrl: cred.base_url || undefined,
      });
    }
  }

  const omadaMap = await loadOmadaCredentialMap(
    auth.user.id,
    list.map((c) => c.id)
  );
  for (const [, omada] of omadaMap) {
    invalidateOmadaDeviceStatus({
      clientId: omada.omadaClientId,
      clientSecret: omada.omadaClientSecret,
      baseUrl: omada.omadaBaseUrl,
      omadacId: omada.omadaOmadacId,
      credentialId: omada.credentialId,
    });
  }

  return NextResponse.json({ cleared: true, creds: list.length });
}
