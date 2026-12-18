import { NextRequest, NextResponse } from "next/server";
import { cacheGet, cacheSet } from "@/lib/cache";
import {
  attachSignedSessionCookie,
  requireAuthenticatedAccess,
} from "@/lib/auth-access";
import { getLiveCartrackSnapshot } from "@/lib/cartrack";
import { loadCartrackAccessState } from "@/lib/cartrack-access-store";
import { loadCartrackConfig } from "@/lib/cartrack-store";

const FORCE_COOLDOWN_MS = 3_000;

export async function GET(request: NextRequest) {
  try {
    const wantsForce = request.nextUrl.searchParams.get("force") === "1";
    const isSummary = request.nextUrl.searchParams.get("summary") === "1";
    const auth = await requireAuthenticatedAccess(request);
    if (!auth.ok) return auth.response;

    const { user, access } = auth;
    if (access.role === "monitoring") {
      return NextResponse.json(
        { error: "Forbidden: Cartrack access not permitted for this account" },
        { status: 403 }
      );
    }
    const ownerAdminId = access.adminUserId;

    // Rate-limit force-refresh per Cartrack tenant so multiple branches share one cooldown.
    const forceCooldownKey = `cartrack-force-cooldown:${ownerAdminId}:${user.id}`;
    let force = false;
    if (wantsForce && !cacheGet<boolean>(forceCooldownKey)) {
      force = true;
      cacheSet(forceCooldownKey, true, FORCE_COOLDOWN_MS);
    }

    const needsAccessGroups = !isSummary || access.role === "branch";
    const [config, accessState] = await Promise.all([
      loadCartrackConfig(ownerAdminId),
      needsAccessGroups
        ? loadCartrackAccessState(ownerAdminId)
        : Promise.resolve({ groups: [], accounts: [] }),
    ]);

    const groupSummaries =
      access.role === "admin"
        ? accessState.groups.map((g) => ({
            id: g.id,
            name: g.name,
            description: g.description,
            vehicleKeys: g.vehicleKeys,
          }))
        : accessState.groups
            .filter((g) => access.allowedGroupIds.includes(g.id))
            .map((g) => ({
              id: g.id,
              name: g.name,
              description: g.description,
              vehicleKeys: g.vehicleKeys,
            }));

    const accessMeta = {
      role: access.role,
      branchName: access.branchName,
      canMarkServiced: access.canMarkServiced,
      canEditVehicles: access.canEditVehicles,
      allowedGroupNames: access.allowedGroupNames,
      email: user.email || "",
    };

    const respondJson = (body: Record<string, unknown>) => {
      const res = NextResponse.json(body);
      if (auth.needsSessionCookie) {
        attachSignedSessionCookie(res, request, user, access);
      }
      return res;
    };

    try {
      const snapshot = await getLiveCartrackSnapshot(ownerAdminId, config, {
        force,
      });

      if (access.role === "branch") {
        const allowedSet = new Set(access.allowedVehicleKeys);
        const filteredVehicles = snapshot.vehicles.filter((v) =>
          allowedSet.has(v.vehicleKey)
        );
        const branchNearLimitCount = filteredVehicles.filter(
          (v) => v.almostReached5000 || v.highestSeverity !== "ok"
        ).length;
        if (isSummary) {
          return respondJson({
            configured: snapshot.configured,
            alertCount: branchNearLimitCount,
          });
        }
        const totalFleetKm =
          Math.round(
            filteredVehicles.reduce((sum, v) => sum + v.totalKmRun, 0) * 10
          ) / 10;
        const almostReached5000Count = filteredVehicles.filter(
          (v) => v.almostReached5000
        ).length;
        const maintenanceAlertCount = filteredVehicles.filter(
          (v) => v.highestSeverity !== "ok"
        ).length;

        const vehicleCustomizations: Record<string, (typeof config.vehicles)[string]> = {};
        if (access.canEditVehicles) {
          for (const v of filteredVehicles) {
            if (config.vehicles[v.vehicleKey]) {
              vehicleCustomizations[v.vehicleKey] = config.vehicles[v.vehicleKey];
            }
          }
        }

        return respondJson({
          configured: snapshot.configured,
          fetchedAt: snapshot.fetchedAt,
          vehicles: filteredVehicles,
          totalFleetKm,
          almostReached5000Count,
          maintenanceAlertCount,
          vehicleTypes: config.vehicleTypes,
          maintenanceRules: config.maintenanceRules,
          vehicleCustomizations,
          groups: groupSummaries,
          access: accessMeta,
        });
      }

      if (isSummary) {
        const adminNearLimitCount = snapshot.vehicles.filter(
          (v) => v.almostReached5000 || v.highestSeverity !== "ok"
        ).length;
        return respondJson({
          configured: snapshot.configured,
          alertCount: adminNearLimitCount,
        });
      }

      return respondJson({
        ...snapshot,
        vehicleTypes: config.vehicleTypes,
        maintenanceRules: config.maintenanceRules,
        vehicleCustomizations: config.vehicles,
        groups: groupSummaries,
        access: accessMeta,
      });
    } catch (apiError) {
      const message =
        apiError instanceof Error
          ? apiError.message
          : "Failed to fetch live Cartrack telemetry";
      return respondJson({
        configured: Boolean(config.username && config.password),
        fetchedAt: Date.now(),
        vehicles: [],
        totalFleetKm: 0,
        almostReached5000Count: 0,
        maintenanceAlertCount: 0,
        vehicleTypes: config.vehicleTypes,
        maintenanceRules: config.maintenanceRules,
        groups: groupSummaries,
        access: accessMeta,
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
