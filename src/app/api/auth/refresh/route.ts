import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  attachSignedSessionCookieForToken,
  clearSignedSessionCookie,
  invalidateAuthTokenCache,
  isSecureRequest,
  resolveUserAccessInfo,
} from "@/lib/auth-access";

function parseCookies(request: Request): Record<string, string> {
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

function setAuthCookies(
  response: NextResponse,
  accessToken: string,
  refreshToken: string,
  secure: boolean
) {
  response.cookies.set("sb-access-token", accessToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7, // 7 days
  });
  response.cookies.set("sb-refresh-token", refreshToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30, // 30 days
  });
  return response;
}

export async function POST(request: Request) {
  try {
    const cookies = parseCookies(request);
    const refreshToken = cookies["sb-refresh-token"];

    if (!refreshToken) {
      // Never delete auth cookies here — a failed refresh must not log the
      // account out; the UI keeps the session and shows the expiry banner
      // until the user clicks "Log in again" or Logout themselves.
      return NextResponse.json({ error: "No refresh token" }, { status: 401 });
    }

    const supabase = getSupabaseServiceRole();
    const { data, error } = await supabase.auth.refreshSession({
      refresh_token: refreshToken,
    });

    if (error || !data.session) {
      return NextResponse.json(
        { error: "Session refresh failed" },
        { status: 401 }
      );
    }

    if (cookies["sb-access-token"]) {
      invalidateAuthTokenCache(cookies["sb-access-token"]);
    }

    const secureCookie = isSecureRequest(request);
    const response = setAuthCookies(
      NextResponse.json({ ok: true }),
      data.session.access_token,
      data.session.refresh_token,
      secureCookie
    );

    if (data.user) {
      const access = await resolveUserAccessInfo(data.user, { force: true });
      attachSignedSessionCookieForToken(
        response,
        data.session.access_token,
        data.user,
        access,
        secureCookie
      );
    } else {
      clearSignedSessionCookie(response);
    }

    return response;
  } catch {
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
