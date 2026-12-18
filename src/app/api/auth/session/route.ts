import { NextResponse } from "next/server";
import {
  attachSignedSessionCookie,
  requireAuthenticatedAccess,
} from "@/lib/auth-access";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedAccess(request);
    if (!auth.ok) {
      return NextResponse.json(
        { authenticated: false },
        { status: auth.response.status }
      );
    }

    const response = NextResponse.json({
      authenticated: true,
      user: {
        id: auth.user.id,
        email: auth.user.email,
        role: auth.access.role,
        branchName: auth.access.branchName,
        canMarkServiced: auth.access.canMarkServiced,
        canEditVehicles: auth.access.canEditVehicles,
        allowedGroupNames: auth.access.allowedGroupNames,
        allowedProjectCount:
          auth.access.role === "monitoring"
            ? auth.access.allowedProjectIds.length
            : null,
      },
    });
    if (auth.needsSessionCookie) {
      attachSignedSessionCookie(response, request, auth.user, auth.access);
    }
    return response;
  } catch {
    return NextResponse.json({ authenticated: false }, { status: 401 });
  }
}
