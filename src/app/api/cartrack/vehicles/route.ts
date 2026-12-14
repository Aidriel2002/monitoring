import { NextRequest, NextResponse } from "next/server";
import { cacheGet, cacheSet } from "@/lib/cache";
import { getSupabaseServiceRole } from "@/lib/supabase";
import { getLiveCartrackSnapshot } from "@/lib/cartrack";
import { loadCartrackConfig } from "@/lib/cartrack-store";

const FORCE_COOLDOWN_MS = 3_000;

async function getUser(request: Request) {
  const cookieHeader = request.headers.get("cookie") || "";
  const cookies = Object.fromEntries(
    cookieHeader.split(";").map((c) => {
      const [key, ...val] = c.trim().split("=");
      return [key, val.join("=")];
    })
  );

  const accessToken = cookies["sb-access-token"];
  if (!accessToken) return null;

  const supabase = getSupabaseServiceRole();
  const { data } = await supabase.auth.getUser(accessToken);
  return data.user;
}

export async function GET(request: NextRequest) {
  try {
    const user = await getUser(request);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const wantsForce = request.nextUrl.searchParams.get("force") === "1";
    const forceCooldownKey = `cartrack-force-cooldown:${user.id}`;
    let force = false;
    if (wantsForce && !cacheGet<boolean>(forceCooldownKey)) {
      force = true;
      cacheSet(forceCooldownKey, true, FORCE_COOLDOWN_MS);
    }
    const config = await loadCartrackConfig(user.id, { force });

    try {
      const snapshot = await getLiveCartrackSnapshot(user.id, config, { force });
      return NextResponse.json({
        ...snapshot,
        vehicleTypes: config.vehicleTypes,
        maintenanceRules: config.maintenanceRules,
      });
    } catch (apiError) {
      const message =
        apiError instanceof Error
          ? apiError.message
          : "Failed to fetch live Cartrack telemetry";
      return NextResponse.json({
        configured: Boolean(config.username && config.password),
        fetchedAt: Date.now(),
        vehicles: [],
        totalFleetKm: 0,
        almostReached5000Count: 0,
        maintenanceAlertCount: 0,
        vehicleTypes: config.vehicleTypes,
        maintenanceRules: config.maintenanceRules,
        error: message,
      });
    }
  } catch (error) {
    console.error("Error in GET /api/cartrack/vehicles:", error);
    return NextResponse.json(
      { error: "Failed to load Cartrack vehicle telemetry" },
      { status: 500 }
    );
  }
}
