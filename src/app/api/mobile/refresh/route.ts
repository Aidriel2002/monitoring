import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { NO_STORE } from "@/lib/mobile-auth";

const fail = (error: string, status: number) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

/** Exchange a refresh token for a new token pair (Supabase rotates both). */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      refreshToken?: unknown;
    };
    const refreshToken =
      typeof body.refreshToken === "string" ? body.refreshToken.trim() : "";
    if (!refreshToken || refreshToken.length > 512) {
      return fail("Refresh token required", 400);
    }

    const supabase = getSupabaseServiceRole();
    const { data, error } = await supabase.auth.refreshSession({
      refresh_token: refreshToken,
    });
    if (error || !data.session) {
      // 401 is the app's signal that the session is truly gone (sign in
      // again). A transient upstream failure must NOT log the user out.
      const status = error?.status;
      const rejected = status === 400 || status === 401 || status === 403;
      return rejected || !error
        ? fail("Session expired", 401)
        : fail("Auth service unavailable", 503);
    }

    return NextResponse.json(
      {
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        expiresAt: (data.session.expires_at ?? 0) * 1000,
      },
      { headers: NO_STORE }
    );
  } catch {
    return fail("Internal server error", 500);
  }
}
