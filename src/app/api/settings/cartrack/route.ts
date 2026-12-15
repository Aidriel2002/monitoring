import { NextRequest, NextResponse } from "next/server";
import { cacheGet, cacheSet } from "@/lib/cache";
import {
  requireAdminAccess,
  requireAuthenticatedAccess,
} from "@/lib/auth-access";
import { fetchRawCartrackVehicles } from "@/lib/cartrack";
import { loadCartrackConfig, saveCartrackConfig } from "@/lib/cartrack-store";
import {
  buildVehicleKey,
  toPublicCartrackConfig,
  validateCartrackBaseUrl,
  type CartrackConfig,
} from "@/lib/cartrack-types";

const TEST_COOLDOWN_MS = 10_000;

export async function GET(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;

    const cfg = await loadCartrackConfig(auth.user.id);
    return NextResponse.json({ config: toPublicCartrackConfig(cfg) });
  } catch (error) {
    console.error("Error loading Cartrack settings:", error);
    return NextResponse.json(
      { error: "Failed to load Cartrack settings" },
      { status: 500 }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const user = auth.user;

    const body = (await request.json().catch(() => null)) as Partial<
      CartrackConfig & { clearPassword?: boolean }
    > | null;
    if (!body) {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const existing = await loadCartrackConfig(user.id);
    const incomingPass =
      typeof body.password === "string" ? body.password.trim() : "";

    let validatedBaseUrl = existing.baseUrl;
    if (body.baseUrl !== undefined) {
      const checked = validateCartrackBaseUrl(body.baseUrl);
      if (!checked.ok) {
        return NextResponse.json({ error: checked.error }, { status: 400 });
      }
      validatedBaseUrl = checked.url;
    }

    const nextConfig: CartrackConfig = {
      baseUrl: validatedBaseUrl,
      username:
        typeof body.username === "string"
          ? body.username.trim()
          : existing.username,
      password: body.clearPassword
        ? ""
        : incomingPass || existing.password,
      vehicleTypes: Array.isArray(body.vehicleTypes)
        ? body.vehicleTypes
        : existing.vehicleTypes,
      maintenanceRules: Array.isArray(body.maintenanceRules)
        ? body.maintenanceRules
        : existing.maintenanceRules,
      vehicles:
        body.vehicles && typeof body.vehicles === "object"
          ? body.vehicles
          : existing.vehicles,
      updatedAt: new Date().toISOString(),
    };

    const saved = await saveCartrackConfig(user.id, nextConfig);
    return NextResponse.json({ config: toPublicCartrackConfig(saved) });
  } catch (error) {
    console.error("Error saving Cartrack settings:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to save Cartrack settings",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedAccess(request);
    if (!auth.ok) return auth.response;
    const { user, access } = auth;
    if (access.role === "monitoring") {
      return NextResponse.json(
        { error: "Forbidden: Cartrack access not permitted for this account" },
        { status: 403 }
      );
    }

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const action = typeof body?.action === "string" ? body.action : "";

    if (action === "test") {
      if (access.role !== "admin") {
        return NextResponse.json(
          { error: "Forbidden: administrator access required" },
          { status: 403 }
        );
      }
      const existing = await loadCartrackConfig(user.id);
      const testCooldownKey = `cartrack-test-cooldown:${user.id}`;
      const lockedUntil = cacheGet<number>(testCooldownKey);
      if (lockedUntil && lockedUntil > Date.now()) {
        const retryAfterSeconds = Math.ceil((lockedUntil - Date.now()) / 1000);
        return NextResponse.json(
          {
            error: `Please wait ${retryAfterSeconds}s before testing Cartrack again.`,
            retryAfterSeconds,
          },
          { status: 429 }
        );
      }

      const checked = validateCartrackBaseUrl(body?.baseUrl ?? existing.baseUrl);
      if (!checked.ok) {
        return NextResponse.json({ error: checked.error }, { status: 400 });
      }
      const baseUrl = checked.url;
      const username =
        typeof body?.username === "string" && body.username.trim()
          ? body.username.trim()
          : existing.username;
      const password =
        typeof body?.password === "string" && body.password.trim()
          ? body.password.trim()
          : existing.password;

      if (!username || !password) {
        return NextResponse.json(
          { error: "Cartrack API username and password are required." },
          { status: 400 }
        );
      }

      cacheSet(testCooldownKey, Date.now() + TEST_COOLDOWN_MS, TEST_COOLDOWN_MS);
      const rawVehicles = await fetchRawCartrackVehicles(
        baseUrl,
        username,
        password
      );

      // Persist discovered credentials & newly discovered vehicles if requested.
      let updatedConfig = existing;
      if (body?.saveAndSync === true) {
        const mergedVehicles = { ...existing.vehicles };
        const defaultTypeId = existing.vehicleTypes[0]?.id || "sedan";
        for (const raw of rawVehicles) {
          const key = buildVehicleKey(raw.registration, raw.vehicleId);
          if (!mergedVehicles[key]) {
            mergedVehicles[key] = {
              vehicleKey: key,
              vehicleId: raw.vehicleId,
              registration: raw.registration,
              customName: "",
              vehicleTypeId: defaultTypeId,
              manualOdometerKm: null,
              apiOdometerAtManualSave: null,
              lastServiceKmByRule: {},
            };
          } else if (raw.vehicleId && !mergedVehicles[key].vehicleId) {
            mergedVehicles[key] = {
              ...mergedVehicles[key],
              vehicleId: raw.vehicleId,
            };
          }
        }
        updatedConfig = await saveCartrackConfig(user.id, {
          ...existing,
          baseUrl,
          username,
          password,
          vehicles: mergedVehicles,
        });
      }

      return NextResponse.json({
        ok: true,
        count: rawVehicles.length,
        rawVehicles,
        config: toPublicCartrackConfig(updatedConfig),
      });
    }

    if (action === "markServiced") {
      const vehicleKey =
        typeof body?.vehicleKey === "string" ? body.vehicleKey.trim() : "";
      const ruleId =
        typeof body?.ruleId === "string" ? body.ruleId.trim() : "";
      const completedAtKm = Number(body?.completedAtKm);

      if (access.role === "branch") {
        if (
          !access.canMarkServiced ||
          !access.allowedVehicleKeys.includes(vehicleKey)
        ) {
          return NextResponse.json(
            { error: "Forbidden: you do not have permission to update this vehicle" },
            { status: 403 }
          );
        }
      }

      const ownerAdminId = access.adminUserId;
      const existing = await loadCartrackConfig(ownerAdminId);

      if (!vehicleKey || !ruleId || !Number.isFinite(completedAtKm) || completedAtKm < 0) {
        return NextResponse.json(
          { error: "Invalid vehicleKey, ruleId, or completedAtKm" },
          { status: 400 }
        );
      }

      const prevVehicle = existing.vehicles[vehicleKey] || {
        vehicleKey,
        vehicleId:
          typeof body?.vehicleId === "string" ? body.vehicleId : null,
        registration:
          typeof body?.registration === "string" && body.registration.trim()
            ? body.registration.trim()
            : vehicleKey,
        customName: "",
        vehicleTypeId: existing.vehicleTypes[0]?.id || "sedan",
        manualOdometerKm: null,
        apiOdometerAtManualSave: null,
        lastServiceKmByRule: {},
      };

      const saved = await saveCartrackConfig(ownerAdminId, {
        ...existing,
        vehicles: {
          ...existing.vehicles,
          [vehicleKey]: {
            ...prevVehicle,
            lastServiceKmByRule: {
              ...prevVehicle.lastServiceKmByRule,
              [ruleId]: Math.round(completedAtKm * 10) / 10,
            },
          },
        },
      });

      return NextResponse.json({
        ok: true,
        ...(access.role === "admin"
          ? { config: toPublicCartrackConfig(saved) }
          : {}),
      });
    }

    if (action === "updateVehicle") {
      const vehicleKey =
        typeof body?.vehicleKey === "string" ? body.vehicleKey.trim() : "";
      if (!vehicleKey) {
        return NextResponse.json(
          { error: "vehicleKey is required" },
          { status: 400 }
        );
      }

      if (access.role === "branch") {
        if (
          !access.canEditVehicles ||
          !access.allowedVehicleKeys.includes(vehicleKey)
        ) {
          return NextResponse.json(
            {
              error:
                "Forbidden: you do not have permission to edit this vehicle",
            },
            { status: 403 }
          );
        }
      }

      const ownerAdminId = access.adminUserId;
      const existing = await loadCartrackConfig(ownerAdminId);

      // Branch accounts can only update existing vehicles assigned to them, never add arbitrary or delete vehicles.
      const prevVehicle = existing.vehicles[vehicleKey];
      if (access.role === "branch" && !prevVehicle) {
        return NextResponse.json(
          { error: "Vehicle configuration not found" },
          { status: 404 }
        );
      }

      const validTypeIds = new Set(existing.vehicleTypes.map((t) => t.id));
      const requestedTypeId =
        typeof body?.vehicleTypeId === "string"
          ? body.vehicleTypeId.trim()
          : "";
      const nextTypeId = validTypeIds.has(requestedTypeId)
        ? requestedTypeId
        : prevVehicle?.vehicleTypeId || existing.vehicleTypes[0]?.id || "sedan";

      const customName =
        typeof body?.customName === "string"
          ? body.customName.trim().slice(0, 80)
          : prevVehicle?.customName || "";

      let customAlertKm: number | null = prevVehicle?.customAlertKm ?? null;
      if (body?.customAlertKm === null || body?.customAlertKm === "") {
        customAlertKm = null;
      } else if (body?.customAlertKm !== undefined) {
        const parsed = Number(body.customAlertKm);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return NextResponse.json(
            { error: "Custom alert km must be a positive number" },
            { status: 400 }
          );
        }
        customAlertKm = Math.round(parsed * 10) / 10;
      }

      let photoUrl: string | null = prevVehicle?.photoUrl ?? null;
      if (body?.photoUrl === null || body?.photoUrl === "") {
        photoUrl = null;
      } else if (typeof body?.photoUrl === "string") {
        const trimmedPhoto = body.photoUrl.trim();
        const isSafeDataImage =
          trimmedPhoto.startsWith("data:image/") && trimmedPhoto.length <= 200_000;
        const isHttpsUrl = trimmedPhoto.startsWith("https://");
        if (!isSafeDataImage && !isHttpsUrl) {
          return NextResponse.json(
            { error: "Invalid vehicle photo format or size limit exceeded" },
            { status: 400 }
          );
        }
        photoUrl = trimmedPhoto;
      }

      const nextLastService: Record<string, number> = {
        ...(prevVehicle?.lastServiceKmByRule || {}),
      };
      if (
        body?.lastServiceKmByRule &&
        typeof body.lastServiceKmByRule === "object"
      ) {
        for (const [ruleId, rawVal] of Object.entries(
          body.lastServiceKmByRule as Record<string, unknown>
        )) {
          const num = Number(rawVal);
          if (Number.isFinite(num) && num >= 0) {
            nextLastService[ruleId] = Math.round(num * 10) / 10;
          }
        }
      }

      const baseVehicle = prevVehicle || {
        vehicleKey,
        vehicleId: typeof body?.vehicleId === "string" ? body.vehicleId : null,
        registration:
          typeof body?.registration === "string" && body.registration.trim()
            ? body.registration.trim()
            : vehicleKey,
        customName: "",
        vehicleTypeId: nextTypeId,
        manualOdometerKm: null,
        apiOdometerAtManualSave: null,
        lastServiceKmByRule: {},
      };

      const saved = await saveCartrackConfig(ownerAdminId, {
        ...existing,
        vehicles: {
          ...existing.vehicles,
          [vehicleKey]: {
            ...baseVehicle,
            customName,
            vehicleTypeId: nextTypeId,
            customAlertKm,
            photoUrl,
            lastServiceKmByRule: nextLastService,
          },
        },
      });

      return NextResponse.json({
        ok: true,
        vehicle: saved.vehicles[vehicleKey],
        ...(access.role === "admin"
          ? { config: toPublicCartrackConfig(saved) }
          : {}),
      });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.error("Cartrack settings action failed:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Cartrack API request failed",
      },
      { status: 400 }
    );
  }
}
