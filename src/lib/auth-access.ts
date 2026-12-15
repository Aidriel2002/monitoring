import { NextResponse } from "next/server";
import { createClient, type User } from "@supabase/supabase-js";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  findBranchAccountByUserId,
  loadCartrackAccessState,
} from "@/lib/cartrack-access-store";
import {
  computeAllowedVehicleKeys,
  type SessionAccessInfo,
} from "@/lib/cartrack-access-types";

export function parseRequestCookies(request: Request): Record<string, string> {
  const cookieHeader = request.headers.get("cookie") || "";
  return Object.fromEntries(
    cookieHeader
      .split(";")
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => {
        const [key, ...val] = c.split("=");
        return [key, val.join("=")];
      })
  );
}

/**
 * Only mark auth cookies `Secure` when the request actually arrived over HTTPS.
 * Avoids breaking logins on local LAN HTTP deployments (`http://192.168.x.x:3000`)
 * where production-mode cookies with `Secure` would be silently rejected by browsers.
 */
export function isSecureRequest(request: Request): boolean {
  const xfProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (xfProto) return xfProto === "https";
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return process.env.NODE_ENV === "production";
  }
}

/**
 * Isolated service-role client configured for server-side Supabase Auth admin APIs
 * (creating/updating/deleting branch user accounts) without retaining session state.
 */
export function getSupabaseAuthAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      "Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables"
    );
  }
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

export async function getAuthenticatedSupabaseUser(
  request: Request
): Promise<User | null> {
  const cookies = parseRequestCookies(request);
  const accessToken = cookies["sb-access-token"];
  if (!accessToken) return null;

  const supabase = getSupabaseServiceRole();
  const { data, error } = await supabase.auth.getUser(accessToken);
  if (error || !data.user) return null;
  return data.user;
}

/**
 * Resolve role ("admin" vs "branch") and allowed Cartrack vehicle scope for a user.
 * Checks both Supabase immutable `app_metadata` AND `cartrack_branch_accounts` so a
 * branch user can never self-escalate or retain access after removal/deactivation.
 */
export async function resolveUserAccessInfo(
  user: User,
  options?: { force?: boolean }
): Promise<SessionAccessInfo> {
  const appMeta = (user.app_metadata || {}) as Record<string, unknown>;
  const metaRole = appMeta.role === "branch" ? "branch" : null;
  const metaAdminId =
    typeof appMeta.admin_user_id === "string" ? appMeta.admin_user_id : "";

  const branchRow = await findBranchAccountByUserId(user.id, {
    force: options?.force,
    adminUserIdHint: metaAdminId || undefined,
  });

  if (metaRole === "branch" || branchRow) {
    const adminUserId = branchRow?.adminUserId || metaAdminId;
    if (!branchRow || !adminUserId || !branchRow.isActive) {
      return {
        role: "branch",
        adminUserId: adminUserId || "",
        branchName:
          branchRow?.branchName ||
          (typeof user.user_metadata?.branch_name === "string"
            ? user.user_metadata.branch_name
            : null),
        canMarkServiced: false,
        canEditVehicles: false,
        isActive: false,
        allowedGroupIds: [],
        allowedGroupNames: [],
        allowedVehicleKeys: [],
      };
    }

    const state = await loadCartrackAccessState(adminUserId, {
      force: options?.force,
    });
    const allowedVehicleKeys = computeAllowedVehicleKeys(branchRow, state.groups);
    const groupMap = new Map(state.groups.map((g) => [g.id, g.name]));
    const allowedGroupIds = branchRow.groupIds.filter((id) => groupMap.has(id));
    const allowedGroupNames = allowedGroupIds
      .map((id) => groupMap.get(id) || "")
      .filter(Boolean);

    return {
      role: "branch",
      adminUserId,
      branchName: branchRow.branchName,
      canMarkServiced: branchRow.canMarkServiced,
      canEditVehicles: branchRow.canEditVehicles,
      isActive: branchRow.isActive,
      allowedGroupIds,
      allowedGroupNames,
      allowedVehicleKeys,
    };
  }

  return {
    role: "admin",
    adminUserId: user.id,
    branchName: null,
    canMarkServiced: true,
    canEditVehicles: true,
    isActive: true,
    allowedGroupIds: [],
    allowedGroupNames: [],
    allowedVehicleKeys: [],
  };
}

export type AuthCheckResult =
  | { ok: true; user: User; access: SessionAccessInfo }
  | { ok: false; response: NextResponse };

export async function requireAuthenticatedAccess(
  request: Request,
  options?: { force?: boolean }
): Promise<AuthCheckResult> {
  const user = await getAuthenticatedSupabaseUser(request);
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }
  const access = await resolveUserAccessInfo(user, options);
  if (access.role === "branch" && !access.isActive) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "This branch account has been deactivated by an administrator." },
        { status: 403 }
      ),
    };
  }
  return { ok: true, user, access };
}

export async function requireAdminAccess(
  request: Request
): Promise<AuthCheckResult> {
  const auth = await requireAuthenticatedAccess(request);
  if (!auth.ok) return auth;
  if (auth.access.role !== "admin") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Forbidden: administrator access required" },
        { status: 403 }
      ),
    };
  }
  return auth;
}
