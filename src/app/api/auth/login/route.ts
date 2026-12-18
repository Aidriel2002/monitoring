import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  attachSignedSessionCookieForToken,
  isSecureRequest,
  resolveUserAccessInfo,
} from "@/lib/auth-access";

async function readCredentials(request: Request): Promise<{
  email: string;
  password: string;
  isFormSubmit: boolean;
}> {
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("application/json")) {
    const body = (await request.json().catch(() => ({}))) as {
      email?: unknown;
      password?: unknown;
    };
    return {
      email: typeof body.email === "string" ? body.email.trim() : "",
      password: typeof body.password === "string" ? body.password : "",
      isFormSubmit: false,
    };
  }
  const form = await request.formData().catch(() => null);
  return {
    email: typeof form?.get("email") === "string" ? String(form.get("email")).trim() : "",
    password:
      typeof form?.get("password") === "string" ? String(form.get("password")) : "",
    isFormSubmit: true,
  };
}

export async function POST(request: Request) {
  const { email, password, isFormSubmit } = await readCredentials(request);

  const failResponse = (message: string, status: number) => {
    if (isFormSubmit) {
      const url = new URL("/login", request.url);
      url.searchParams.set("error", message);
      return NextResponse.redirect(url, 303);
    }
    return NextResponse.json({ error: message }, { status });
  };

  try {
    if (!email || !password) {
      return failResponse("Email and password are required", 400);
    }

    const supabase = getSupabaseServiceRole();
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error || !data.session || !data.user) {
      return failResponse(error?.message || "Invalid email or password", 401);
    }

    const access = await resolveUserAccessInfo(data.user, { force: true });
    if (access.role !== "admin" && !access.isActive) {
      return failResponse(
        "This account has been deactivated by an administrator.",
        403
      );
    }

    const redirectTo = access.role === "branch" ? "/cartrack" : "/dashboard";
    const secureCookie = isSecureRequest(request);

    const response = isFormSubmit
      ? NextResponse.redirect(new URL(redirectTo, request.url), 303)
      : NextResponse.json({
          user: data.user,
          session: data.session,
          role: access.role,
          branchName: access.branchName,
          redirectTo,
        });

    response.cookies.set("sb-access-token", data.session.access_token, {
      httpOnly: true,
      secure: secureCookie,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7, // 7 days
    });

    response.cookies.set("sb-refresh-token", data.session.refresh_token, {
      httpOnly: true,
      secure: secureCookie,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 30, // 30 days
    });

    attachSignedSessionCookieForToken(
      response,
      data.session.access_token,
      data.user,
      access,
      secureCookie
    );

    return response;
  } catch {
    return failResponse("Internal server error", 500);
  }
}
