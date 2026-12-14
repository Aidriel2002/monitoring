import { NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { resolveUserAccessInfo } from "@/lib/auth-access";

export async function POST(request: Request) {
  try {
    const { email, password } = await request.json();

    if (!email || !password) {
      return NextResponse.json(
        { error: "Email and password are required" },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServiceRole();
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }

    const access = await resolveUserAccessInfo(data.user, { force: true });
    if (access.role === "branch" && !access.isActive) {
      return NextResponse.json(
        { error: "This branch account has been deactivated by an administrator." },
        { status: 403 }
      );
    }

    const redirectTo = access.role === "branch" ? "/cartrack" : "/dashboard";

    const response = NextResponse.json({
      user: data.user,
      session: data.session,
      role: access.role,
      branchName: access.branchName,
      redirectTo,
    });

    // Set auth cookie
    response.cookies.set("sb-access-token", data.session.access_token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7, // 7 days
    });

    response.cookies.set("sb-refresh-token", data.session.refresh_token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 30, // 30 days
    });

    return response;
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
