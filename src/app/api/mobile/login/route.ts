import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { resolveUserAccessInfo } from "@/lib/auth-access";
import {
  NO_STORE,
  clearLoginFailures,
  clientIp,
  loginBlockedForMs,
  recordLoginFailure,
} from "@/lib/mobile-auth";

const fail = (error: string, status: number, extra?: HeadersInit) =>
  NextResponse.json({ error }, { status, headers: { ...NO_STORE, ...extra } });

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      email?: unknown;
      password?: unknown;
    };
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!email || !password || email.length > 254 || password.length > 256) {
      return fail("Email and password are required", 400);
    }

    const ip = clientIp(request);
    const keys = [`ip:${ip}`, `acct:${email.toLowerCase()}`];
    const blockedMs = Math.max(...keys.map(loginBlockedForMs));
    if (blockedMs > 0) {
      return fail("Too many attempts. Try again later.", 429, {
        "Retry-After": String(Math.ceil(blockedMs / 1000)),
      });
    }

    const supabase = getSupabaseServiceRole();
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    if (error || !data.session || !data.user) {
      keys.forEach(recordLoginFailure);
      // Same message for unknown user / wrong password — no account probing.
      return fail("Invalid email or password", 401);
    }

    const access = await resolveUserAccessInfo(data.user, { force: true });
    if (access.role !== "admin" && !access.isActive) {
      return fail("This account has been deactivated by an administrator.", 403);
    }
    if (access.role === "branch") {
      return fail("This account has no monitoring access.", 403);
    }

    keys.forEach(clearLoginFailures);
    return NextResponse.json(
      {
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        expiresAt: (data.session.expires_at ?? 0) * 1000,
        email: data.user.email ?? email,
        role: access.role,
      },
      { headers: NO_STORE }
    );
  } catch {
    return fail("Internal server error", 500);
  }
}
