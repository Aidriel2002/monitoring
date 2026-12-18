import { NextResponse } from "next/server";
import {
  clearSignedSessionCookie,
  invalidateAuthTokenCache,
  parseRequestCookies,
} from "@/lib/auth-access";

export async function POST(request: Request) {
  const cookies = parseRequestCookies(request);
  invalidateAuthTokenCache(cookies["sb-access-token"]);

  const response = NextResponse.json({ success: true });

  response.cookies.delete("sb-access-token");
  response.cookies.delete("sb-refresh-token");
  clearSignedSessionCookie(response);

  return response;
}
