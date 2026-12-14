import { cacheGet, cacheSet } from "@/lib/cache";
import {
  buildVehicleKey,
  evaluateVehicleMaintenance,
  validateCartrackBaseUrl,
  type CartrackConfig,
  type LiveCartrackVehicle,
  type RawCartrackTelemetry,
} from "@/lib/cartrack-types";

/** Share Cartrack API responses for 6s across dashboard/tabs without stressing Cartrack or Supabase. */
const LIVE_TELEMETRY_TTL_MS = 6_000;
const REQUEST_TIMEOUT_MS = 15_000;

interface CartrackStatusApiItem {
  vehicle_id?: number | string | null;
  registration?: string | null;
  latitude?: number | string | null;
  longitude?: number | string | null;
  speed?: number | string | null;
  bearing?: number | string | null;
  ignition?: boolean | string | number | null;
  position_description?: string | null;
  event_ts?: string | null;
  odometer?: number | string | null;
  location?: {
    latitude?: number | string | null;
    longitude?: number | string | null;
    position_description?: string | null;
    updated?: string | null;
  } | null;
}

interface CartrackVehicleApiItem {
  vehicle_id?: number | string | null;
  registration?: string | null;
  odometer?: number | string | null;
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toOptionalBool(val: unknown): boolean | null {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "on") return true;
    if (s === "false" || s === "0" || s === "off") return false;
  }
  return null;
}

async function cartrackGet<T>(
  baseUrl: string,
  username: string,
  password: string,
  pathAndQuery: string
): Promise<T> {
  const checked = validateCartrackBaseUrl(baseUrl);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const url = `${checked.url}${pathAndQuery}`;
  const basic = Buffer.from(`${username}:${password}`).toString("base64");
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Basic ${basic}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: controller.signal,
    });

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const apiMsg =
        parsed && typeof parsed === "object" && "message" in parsed
          ? String((parsed as { message?: unknown }).message)
          : text.slice(0, 180);
      if (res.status === 401 || res.status === 403) {
        throw new Error("Cartrack authentication failed — check API username, password, and region URL.");
      }
      if (res.status === 429) {
        throw new Error("Cartrack API rate limit reached — please wait a few seconds.");
      }
      throw new Error(`Cartrack API error (${res.status}): ${apiMsg || res.statusText}`);
    }

    return parsed as T;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("Cartrack API request timed out");
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function fetchRawCartrackVehicles(
  baseUrl: string,
  username: string,
  password: string
): Promise<RawCartrackTelemetry[]> {
  // Fetch live status (coords, speed, ignition, odometer in km).
  const statusPayload = await cartrackGet<{
    data?: CartrackStatusApiItem[];
  }>(baseUrl, username, password, "/rest/vehicles/status?odometer_in_km=true&limit=1000");

  const statusItems = Array.isArray(statusPayload?.data) ? statusPayload.data : [];

  // Fallback/supplement with /rest/vehicles so vehicles without recent status still appear.
  let listItems: CartrackVehicleApiItem[] = [];
  if (statusItems.length === 0) {
    const listPayload = await cartrackGet<{
      data?: CartrackVehicleApiItem[];
    }>(baseUrl, username, password, "/rest/vehicles?limit=1000");
    listItems = Array.isArray(listPayload?.data) ? listPayload.data : [];
  }

  const byKey = new Map<string, RawCartrackTelemetry>();

  for (const item of statusItems) {
    const registration = (item.registration || "").trim();
    const vehicleId = item.vehicle_id != null ? String(item.vehicle_id) : null;
    const key = buildVehicleKey(registration, vehicleId);

    const lat = toFiniteNumber(item.latitude ?? item.location?.latitude);
    const lng = toFiniteNumber(item.longitude ?? item.location?.longitude);
    const odo = toFiniteNumber(item.odometer);

    byKey.set(key, {
      vehicleId,
      registration: registration || key,
      latitude: lat,
      longitude: lng,
      speedKmh: toFiniteNumber(item.speed),
      bearing: toFiniteNumber(item.bearing),
      ignition: toOptionalBool(item.ignition),
      positionDescription:
        (item.position_description ?? item.location?.position_description ?? null) || null,
      eventTs: (item.event_ts ?? item.location?.updated ?? null) || null,
      apiOdometerKm: odo,
    });
  }

  for (const item of listItems) {
    const registration = (item.registration || "").trim();
    const vehicleId = item.vehicle_id != null ? String(item.vehicle_id) : null;
    const key = buildVehicleKey(registration, vehicleId);
    if (byKey.has(key)) continue;

    byKey.set(key, {
      vehicleId,
      registration: registration || key,
      latitude: null,
      longitude: null,
      speedKmh: null,
      bearing: null,
      ignition: null,
      positionDescription: null,
      eventTs: null,
      apiOdometerKm: toFiniteNumber(item.odometer),
    });
  }

  return [...byKey.values()];
}

export interface LiveCartrackSnapshot {
  configured: boolean;
  fetchedAt: number;
  vehicles: LiveCartrackVehicle[];
  totalFleetKm: number;
  almostReached5000Count: number;
  maintenanceAlertCount: number;
  error?: string;
}

export async function getLiveCartrackSnapshot(
  userId: string,
  config: CartrackConfig,
  options?: { force?: boolean }
): Promise<LiveCartrackSnapshot> {
  if (!config.username || !config.password) {
    // Allow tracking purely from manual odometer entries if added in Settings before API creds,
    // while signaling configured = false so UI guides admin to add API credentials.
    const manualRaw: RawCartrackTelemetry[] = Object.values(config.vehicles).map((v) => ({
      vehicleId: v.vehicleId ?? null,
      registration: v.registration,
      latitude: null,
      longitude: null,
      speedKmh: null,
      bearing: null,
      ignition: null,
      positionDescription: null,
      eventTs: null,
      apiOdometerKm: null,
    }));
    const evaluated = manualRaw.map((r) => evaluateVehicleMaintenance(r, config));
    return buildSnapshot(false, evaluated);
  }

  const liveKey = `cartrack-live:v1:${userId}`;
  if (!options?.force) {
    const cached = cacheGet<LiveCartrackSnapshot>(liveKey);
    if (cached) return cached;
  }

  const rawList = await fetchRawCartrackVehicles(
    config.baseUrl,
    config.username,
    config.password
  );

  // Merge any manual-only customized vehicles not yet returned by status.
  const seenKeys = new Set(rawList.map((r) => buildVehicleKey(r.registration, r.vehicleId)));
  for (const custom of Object.values(config.vehicles)) {
    if (!seenKeys.has(custom.vehicleKey)) {
      rawList.push({
        vehicleId: custom.vehicleId ?? null,
        registration: custom.registration,
        latitude: null,
        longitude: null,
        speedKmh: null,
        bearing: null,
        ignition: null,
        positionDescription: null,
        eventTs: null,
        apiOdometerKm: null,
      });
    }
  }

  const evaluated = rawList
    .map((r) => evaluateVehicleMaintenance(r, config))
    .sort((a, b) => {
      const rank = { overdue: 0, warning: 1, ok: 2 };
      const rDiff = rank[a.highestSeverity] - rank[b.highestSeverity];
      if (rDiff !== 0) return rDiff;
      return b.totalKmRun - a.totalKmRun;
    });

  const snapshot = buildSnapshot(true, evaluated);
  cacheSet(liveKey, snapshot, LIVE_TELEMETRY_TTL_MS);
  return snapshot;
}

function buildSnapshot(
  configured: boolean,
  vehicles: LiveCartrackVehicle[]
): LiveCartrackSnapshot {
  const totalFleetKm =
    Math.round(vehicles.reduce((sum, v) => sum + v.totalKmRun, 0) * 10) / 10;
  const almostReached5000Count = vehicles.filter(
    (v) => v.almostReached5000 || v.highestSeverity === "warning"
  ).length;
  const maintenanceAlertCount = vehicles.filter(
    (v) => v.highestSeverity === "overdue"
  ).length;

  return {
    configured,
    fetchedAt: Date.now(),
    vehicles,
    totalFleetKm,
    almostReached5000Count,
    maintenanceAlertCount,
  };
}
