import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { GET as dashboardGET } from "@/app/api/dashboard/route";
import {
  NO_STORE,
  asCookieRequest,
  readBearerToken,
} from "@/lib/mobile-auth";

/**
 * Compact, read-only site list for the Android client.
 *
 * One request feeds every tab (Dashboard / Offline / All sites), so the app
 * never calls per-page. The heavy lifting (Ruijie/Omada polling, 10-minute
 * cache, durable fallback, viewer project filtering) stays in the existing
 * dashboard handler — this route only reshapes its output:
 *
 *  - no device rows, coordinates or contact data (a few dozen bytes per site)
 *  - strong ETag over the data → `If-None-Match` is answered with an empty 304
 *
 * Site tuple: [groupId, name, onlineDevices, offlineDevices, offlineSinceMs, province]
 */

interface SrcSite {
  groupId: number;
  name: string;
  credentialName?: string;
  province?: string;
  onlineCount: number;
  offlineCount: number;
  oldestOffline?: number;
  devices?: { onlineStatus: string; lastOnline: number }[];
}

interface SrcPayload {
  projects?: SrcSite[];
  degraded?: boolean;
  rateLimitedCredentials?: unknown[];
  builtAt?: number;
  error?: string;
}

type SiteTuple = [number, string, number, number, number, string];

function offlineSince(site: SrcSite): number {
  if (site.offlineCount <= 0) return 0;
  if (site.oldestOffline && site.oldestOffline > 0) return site.oldestOffline;
  const times = (site.devices || [])
    .filter((d) => d.onlineStatus !== "ON" && d.lastOnline > 0)
    .map((d) => d.lastOnline);
  return times.length ? Math.min(...times) : 0;
}

export async function GET(request: Request) {
  const token = readBearerToken(request);
  if (!token) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: NO_STORE }
    );
  }

  try {
    const upstream = await dashboardGET(asCookieRequest(request, token));
    if (!upstream.ok) {
      const body = (await upstream.json().catch(() => ({}))) as {
        error?: string;
      };
      return NextResponse.json(
        { error: body.error || "Request failed" },
        { status: upstream.status, headers: NO_STORE }
      );
    }

    const src = (await upstream.json()) as SrcPayload;
    const sites = src.projects || [];

    if (sites.length === 0 && src.error) {
      return NextResponse.json(
        { error: src.error },
        { status: 503, headers: { ...NO_STORE, "Retry-After": "30" } }
      );
    }

    // Group by project (credential name) exactly like the web "Sites" page.
    const groups = new Map<string, SiteTuple[]>();
    let down = 0;
    let full = 0;
    for (const s of sites) {
      const name = (s.credentialName || "").trim() || "Other Projects";
      const tuple: SiteTuple = [
        s.groupId,
        s.name,
        s.onlineCount,
        s.offlineCount,
        offlineSince(s),
        s.province || "",
      ];
      if (s.offlineCount > 0) {
        down += 1;
        if (s.onlineCount === 0) full += 1;
      }
      const list = groups.get(name);
      if (list) list.push(tuple);
      else groups.set(name, [tuple]);
    }

    const projects = [...groups.entries()]
      .map(([n, list]) => {
        list.sort((a, b) => a[1].localeCompare(b[1]));
        return { n, s: list };
      })
      .sort((a, b) => a.n.localeCompare(b.n));

    const data = {
      v: 1,
      total: sites.length,
      down,
      full,
      degraded:
        Boolean(src.degraded) || (src.rateLimitedCredentials || []).length > 0,
      projects,
    };

    const etag =
      '"' +
      createHash("sha1").update(JSON.stringify(data)).digest("base64url") +
      '"';
    const headers = {
      ETag: etag,
      "Cache-Control": "private, max-age=30",
      Vary: "Authorization",
    };

    if (request.headers.get("if-none-match") === etag) {
      return new NextResponse(null, { status: 304, headers });
    }
    return NextResponse.json({ ...data, at: src.builtAt || Date.now() }, { headers });
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE }
    );
  }
}
