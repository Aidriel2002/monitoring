export interface CartrackVehicleTypeConfig {
  id: string;
  name: string;
  /** Default Change-Oil alert threshold in km for this vehicle type (e.g. 4990). */
  alertKm: number;
  /** Target service interval in km (e.g. 5000 for standard oil change). */
  dueKm: number;
}

export interface CartrackMaintenanceRule {
  id: string;
  name: string;
  description: string;
  /** Alert threshold in km from baseline (default 4990 for Change Oil). */
  alertKm: number;
  /** Target km due (default 5000 for Change Oil, 10000/15000/20000+ for others). */
  dueKm: number;
  /** Optional vehicle type ID; empty/null = applies to all vehicle types. */
  vehicleTypeId?: string | null;
  /** If true, alert/due thresholds use the assigned Vehicle Type's km values. */
  useVehicleTypeThreshold?: boolean;
  enabled: boolean;
}

export interface CartrackVehicleCustomization {
  /** Key identifying the vehicle: prefers registration uppercased, or cartrack:vehicleId */
  vehicleKey: string;
  vehicleId?: string | null;
  registration: string;
  customName: string;
  vehicleTypeId: string;
  /** Optional manual odometer baseline entered by admin (km). */
  manualOdometerKm: number | null;
  /** Cartrack API odometer snapshot when manualOdometerKm was saved, so live delta still adds on top. */
  apiOdometerAtManualSave: number | null;
  /** Optional per-vehicle override for primary oil-change alert km. */
  customAlertKm?: number | null;
  /** Optional compressed image data URL or HTTPS URL shown as the vehicle map marker. */
  photoUrl?: string | null;
  /** Map of maintenance ruleId -> odometer km when that maintenance was last completed. */
  lastServiceKmByRule: Record<string, number>;
}

export interface CartrackConfig {
  baseUrl: string;
  username: string;
  password: string;
  vehicleTypes: CartrackVehicleTypeConfig[];
  maintenanceRules: CartrackMaintenanceRule[];
  vehicles: Record<string, CartrackVehicleCustomization>;
  updatedAt: string;
}

export interface CartrackPublicConfig {
  baseUrl: string;
  username: string;
  hasPassword: boolean;
  vehicleTypes: CartrackVehicleTypeConfig[];
  maintenanceRules: CartrackMaintenanceRule[];
  vehicles: Record<string, CartrackVehicleCustomization>;
  updatedAt: string;
}

export type MaintenanceSeverity = "ok" | "warning" | "overdue";

export interface VehicleMaintenanceStatus {
  ruleId: string;
  ruleName: string;
  description: string;
  /** Kilometers run since the rule's last service baseline (equals total km when baseline = 0). */
  kmSinceService: number;
  alertKm: number;
  dueKm: number;
  remainingToDueKm: number;
  severity: MaintenanceSeverity;
  message: string;
}

export interface LiveCartrackVehicle {
  vehicleKey: string;
  vehicleId: string | null;
  registration: string;
  displayName: string;
  customName: string;
  vehicleTypeId: string;
  vehicleTypeName: string;
  photoUrl: string | null;
  latitude: number | null;
  longitude: number | null;
  speedKmh: number | null;
  bearing: number | null;
  ignition: boolean | null;
  positionDescription: string | null;
  eventTs: string | null;
  apiOdometerKm: number | null;
  manualOdometerKm: number | null;
  /** Effective total kilometers run (uses Cartrack odometer, or manual baseline + API delta). */
  totalKmRun: number;
  /** Primary Change Oil threshold for this vehicle's type (default 4,990 km). */
  primaryAlertKm: number;
  /** Primary Change Oil due target (default 5,000 km). */
  primaryDueKm: number;
  /** km run toward the primary Change Oil rule. */
  primaryKmRun: number;
  almostReached5000: boolean;
  needsOilChange: boolean;
  highestSeverity: MaintenanceSeverity;
  maintenance: VehicleMaintenanceStatus[];
}

export const DEFAULT_CARTRACK_BASE_URL = "https://fleetapi-ph.cartrack.com";

export const CARTRACK_REGIONAL_PRESETS: readonly { label: string; url: string }[] = [
  { label: "Philippines (fleetapi-ph)", url: "https://fleetapi-ph.cartrack.com" },
  { label: "Asia-Pacific / AU (fleetapi-au)", url: "https://fleetapi-au.cartrack.com" },
  { label: "Singapore (fleetapi-sg)", url: "https://fleetapi-sg.cartrack.com" },
  { label: "South Africa (fleetapi-za)", url: "https://fleetapi-za.cartrack.com" },
  { label: "Europe (fleetapi-eu)", url: "https://fleetapi-eu.cartrack.com" },
  { label: "New Zealand (fleetapi-nz)", url: "https://fleetapi-nz.cartrack.com" },
];

export const DEFAULT_VEHICLE_TYPES: readonly CartrackVehicleTypeConfig[] = [
  { id: "sedan", name: "Car / Sedan", alertKm: 4990, dueKm: 5000 },
  { id: "suv-van", name: "SUV / Van", alertKm: 4990, dueKm: 5000 },
  { id: "pickup-truck", name: "Pickup / Truck", alertKm: 4990, dueKm: 5000 },
  { id: "motorcycle", name: "Motorcycle", alertKm: 1450, dueKm: 1500 },
];

export const DEFAULT_MAINTENANCE_RULES: readonly CartrackMaintenanceRule[] = [
  {
    id: "change-oil",
    name: "Change Oil & Oil Filter",
    description: "Engine oil & oil filter replacement before reaching target km",
    alertKm: 4990,
    dueKm: 5000,
    useVehicleTypeThreshold: true,
    enabled: true,
  },
  {
    id: "tire-rotation",
    name: "Tire Rotation & Wheel Check",
    description: "Rotate tires, inspect tread depth, and check alignment",
    alertKm: 9900,
    dueKm: 10000,
    useVehicleTypeThreshold: false,
    enabled: true,
  },
  {
    id: "air-cabin-filter",
    name: "Air & Cabin Filter Service",
    description: "Clean or replace engine air filter and cabin filter",
    alertKm: 14800,
    dueKm: 15000,
    useVehicleTypeThreshold: false,
    enabled: true,
  },
  {
    id: "brake-service",
    name: "Brake Pads & Fluid Inspection",
    description: "Inspect brake pads, rotors, and brake fluid condition",
    alertKm: 19500,
    dueKm: 20000,
    useVehicleTypeThreshold: false,
    enabled: true,
  },
  {
    id: "transmission-coolant",
    name: "Transmission & Coolant Service",
    description: "Flush radiator coolant and inspect transmission/differential oil",
    alertKm: 39500,
    dueKm: 40000,
    useVehicleTypeThreshold: false,
    enabled: true,
  },
  {
    id: "major-overhaul",
    name: "Timing Belt & Major Preventive Check",
    description: "Timing belt/chain, spark plugs, belts, and suspension inspection",
    alertKm: 79000,
    dueKm: 80000,
    useVehicleTypeThreshold: false,
    enabled: true,
  },
];

export function makeDefaultCartrackConfig(): CartrackConfig {
  return {
    baseUrl: DEFAULT_CARTRACK_BASE_URL,
    username: "",
    password: "",
    vehicleTypes: DEFAULT_VEHICLE_TYPES.map((t) => ({ ...t })),
    maintenanceRules: DEFAULT_MAINTENANCE_RULES.map((r) => ({ ...r })),
    vehicles: {},
    updatedAt: "",
  };
}

export function validateCartrackBaseUrl(
  raw: unknown
): { ok: true; url: string } | { ok: false; error: string } {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return { ok: true, url: DEFAULT_CARTRACK_BASE_URL };

  const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  let parsed: URL;
  try {
    parsed = new URL(withProto);
  } catch {
    return { ok: false, error: "Invalid Cartrack API URL." };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "Cartrack API Base URL must use HTTPS (https://).",
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Cartrack API Base URL must not include embedded credentials.",
    };
  }
  if (parsed.port && parsed.port !== "443") {
    return {
      ok: false,
      error: "Cartrack API Base URL must not use non-standard ports.",
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "cartrack.com" && !host.endsWith(".cartrack.com")) {
    return {
      ok: false,
      error: "Cartrack API Base URL must be a valid *.cartrack.com domain.",
    };
  }

  return { ok: true, url: `https://${host}` };
}

export function normalizeBaseUrl(raw: unknown): string {
  const res = validateCartrackBaseUrl(raw);
  return res.ok ? res.url : DEFAULT_CARTRACK_BASE_URL;
}

export function buildVehicleKey(
  registration?: string | null,
  vehicleId?: string | number | null
): string {
  const reg = (registration || "").trim().toUpperCase();
  if (reg) return reg;
  if (vehicleId != null && String(vehicleId).trim()) {
    return `ID:${String(vehicleId).trim()}`;
  }
  return "UNKNOWN";
}

function sanitizePhotoUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 150_000) return null;
  if (
    trimmed.startsWith("data:image/") ||
    /^https?:\/\//i.test(trimmed)
  ) {
    return trimmed;
  }
  return null;
}

export function normalizeCartrackConfig(raw: unknown): CartrackConfig {
  const base = makeDefaultCartrackConfig();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Partial<CartrackConfig>;

  const vehicleTypes = Array.isArray(obj.vehicleTypes)
    ? obj.vehicleTypes
        .filter((t): t is CartrackVehicleTypeConfig => Boolean(t && typeof t.id === "string" && typeof t.name === "string"))
        .map((t) => ({
          id: t.id.trim() || "sedan",
          name: t.name.trim() || "Vehicle",
          alertKm: Math.max(1, Number(t.alertKm) || 4990),
          dueKm: Math.max(1, Number(t.dueKm) || Math.max(5000, Number(t.alertKm) || 5000)),
        }))
    : base.vehicleTypes;

  const maintenanceRules = Array.isArray(obj.maintenanceRules)
    ? obj.maintenanceRules
        .filter((r): r is CartrackMaintenanceRule => Boolean(r && typeof r.id === "string" && typeof r.name === "string"))
        .map((r) => ({
          id: r.id.trim(),
          name: r.name.trim() || "Maintenance",
          description: typeof r.description === "string" ? r.description.trim() : "",
          alertKm: Math.max(1, Number(r.alertKm) || 4990),
          dueKm: Math.max(1, Number(r.dueKm) || Math.max(5000, Number(r.alertKm) || 5000)),
          vehicleTypeId: typeof r.vehicleTypeId === "string" && r.vehicleTypeId.trim() ? r.vehicleTypeId.trim() : null,
          useVehicleTypeThreshold: Boolean(r.useVehicleTypeThreshold),
          enabled: r.enabled !== false,
        }))
    : base.maintenanceRules;

  const vehicles: Record<string, CartrackVehicleCustomization> = {};
  if (obj.vehicles && typeof obj.vehicles === "object") {
    for (const [k, v] of Object.entries(obj.vehicles)) {
      if (!v || typeof v !== "object") continue;
      const reg = typeof v.registration === "string" ? v.registration.trim() : k;
      const key = buildVehicleKey(reg, v.vehicleId) || k;
      const lastMap: Record<string, number> = {};
      if (v.lastServiceKmByRule && typeof v.lastServiceKmByRule === "object") {
        for (const [rk, rv] of Object.entries(v.lastServiceKmByRule)) {
          const num = Number(rv);
          if (Number.isFinite(num) && num >= 0) lastMap[rk] = num;
        }
      }
      vehicles[key] = {
        vehicleKey: key,
        vehicleId: v.vehicleId != null ? String(v.vehicleId) : null,
        registration: reg,
        customName: typeof v.customName === "string" ? v.customName.trim() : "",
        vehicleTypeId:
          typeof v.vehicleTypeId === "string" && v.vehicleTypeId.trim()
            ? v.vehicleTypeId.trim()
            : vehicleTypes[0]?.id || "sedan",
        manualOdometerKm:
          typeof v.manualOdometerKm === "number" && Number.isFinite(v.manualOdometerKm) && v.manualOdometerKm >= 0
            ? v.manualOdometerKm
            : null,
        apiOdometerAtManualSave:
          typeof v.apiOdometerAtManualSave === "number" && Number.isFinite(v.apiOdometerAtManualSave) && v.apiOdometerAtManualSave >= 0
            ? v.apiOdometerAtManualSave
            : null,
        customAlertKm:
          typeof v.customAlertKm === "number" && Number.isFinite(v.customAlertKm) && v.customAlertKm > 0
            ? v.customAlertKm
            : null,
        photoUrl: sanitizePhotoUrl(v.photoUrl),
        lastServiceKmByRule: lastMap,
      };
    }
  }

  return {
    baseUrl: normalizeBaseUrl(obj.baseUrl),
    username: typeof obj.username === "string" ? obj.username.trim() : "",
    password: typeof obj.password === "string" ? obj.password.trim() : "",
    vehicleTypes,
    maintenanceRules,
    vehicles,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  };
}

export function toPublicCartrackConfig(cfg: CartrackConfig): CartrackPublicConfig {
  return {
    baseUrl: cfg.baseUrl,
    username: cfg.username,
    hasPassword: Boolean(cfg.password),
    vehicleTypes: cfg.vehicleTypes,
    maintenanceRules: cfg.maintenanceRules,
    vehicles: cfg.vehicles,
    updatedAt: cfg.updatedAt,
  };
}

export interface RawCartrackTelemetry {
  vehicleId: string | null;
  registration: string;
  latitude: number | null;
  longitude: number | null;
  speedKmh: number | null;
  bearing: number | null;
  ignition: boolean | null;
  positionDescription: string | null;
  eventTs: string | null;
  apiOdometerKm: number | null;
}

/**
 * Evaluate total km run and all enabled maintenance rules for a single vehicle.
 * Total kilometers run comes directly from the Cartrack API odometer.
 */
export function evaluateVehicleMaintenance(
  raw: RawCartrackTelemetry,
  cfg: CartrackConfig
): LiveCartrackVehicle {
  const vehicleKey = buildVehicleKey(raw.registration, raw.vehicleId);
  const custom = cfg.vehicles[vehicleKey];

  const defaultType =
    cfg.vehicleTypes[0] || DEFAULT_VEHICLE_TYPES[0];
  const vehicleType =
    cfg.vehicleTypes.find((t) => t.id === custom?.vehicleTypeId) || defaultType;

  // Vehicle odometer always reflects the live Cartrack API reading.
  const totalKmRun =
    raw.apiOdometerKm != null
      ? Math.round(raw.apiOdometerKm * 10) / 10
      : 0;

  const maintenance: VehicleMaintenanceStatus[] = [];
  let highestSeverity: MaintenanceSeverity = "ok";
  let needsOilChange = false;
  let hasPrimaryRule = false;
  let primaryAlertKm = custom?.customAlertKm ?? vehicleType.alertKm;
  let primaryDueKm = Math.max(vehicleType.dueKm, primaryAlertKm);
  let primaryKmRun = totalKmRun;

  for (const rule of cfg.maintenanceRules) {
    if (!rule.enabled) continue;
    if (rule.vehicleTypeId && rule.vehicleTypeId !== vehicleType.id) continue;

    const baselineKm = custom?.lastServiceKmByRule?.[rule.id] ?? 0;
    const kmSinceService = Math.max(0, Math.round((totalKmRun - baselineKm) * 10) / 10);

    const effectiveAlertKm =
      rule.useVehicleTypeThreshold
        ? custom?.customAlertKm ?? vehicleType.alertKm
        : rule.alertKm;
    const effectiveDueKm =
      rule.useVehicleTypeThreshold
        ? Math.max(vehicleType.dueKm, effectiveAlertKm)
        : Math.max(rule.dueKm, effectiveAlertKm);

    if (rule.id === "change-oil" || rule.useVehicleTypeThreshold) {
      hasPrimaryRule = true;
      primaryAlertKm = effectiveAlertKm;
      primaryDueKm = effectiveDueKm;
      primaryKmRun = kmSinceService;
    }

    let severity: MaintenanceSeverity = "ok";
    const remainingToDueKm = Math.round((effectiveDueKm - kmSinceService) * 10) / 10;
    let message = `${Math.max(0, remainingToDueKm).toLocaleString()} km remaining before due`;

    if (kmSinceService >= effectiveDueKm) {
      severity = "overdue";
      message =
        rule.id === "change-oil" || rule.useVehicleTypeThreshold
          ? `Needs Change Oil NOW (${kmSinceService.toLocaleString()} km / ${effectiveDueKm.toLocaleString()} km)`
          : `${rule.name} DUE (${kmSinceService.toLocaleString()} km / ${effectiveDueKm.toLocaleString()} km)`;
    } else if (kmSinceService >= effectiveAlertKm) {
      severity = "warning";
      message =
        rule.id === "change-oil" || rule.useVehicleTypeThreshold
          ? `Needs Change Oil soon — ${kmSinceService.toLocaleString()} km run (${Math.max(0, remainingToDueKm).toLocaleString()} km left to ${effectiveDueKm.toLocaleString()} km)`
          : `${rule.name} approaching (${kmSinceService.toLocaleString()} / ${effectiveDueKm.toLocaleString()} km)`;
    }

    if (
      (rule.id === "change-oil" || rule.useVehicleTypeThreshold) &&
      severity !== "ok"
    ) {
      needsOilChange = true;
    }
    if (severity === "overdue") {
      highestSeverity = "overdue";
    } else if (severity === "warning" && highestSeverity !== "overdue") {
      highestSeverity = "warning";
    }

    maintenance.push({
      ruleId: rule.id,
      ruleName: rule.name,
      description: rule.description,
      kmSinceService,
      alertKm: effectiveAlertKm,
      dueKm: effectiveDueKm,
      remainingToDueKm,
      severity,
      message,
    });
  }

  const almostReached5000 =
    hasPrimaryRule &&
    primaryKmRun >= primaryAlertKm &&
    primaryKmRun < primaryDueKm;

  return {
    vehicleKey,
    vehicleId: raw.vehicleId,
    registration: raw.registration,
    displayName: custom?.customName || raw.registration || vehicleKey,
    customName: custom?.customName || "",
    vehicleTypeId: vehicleType.id,
    vehicleTypeName: vehicleType.name,
    photoUrl: custom?.photoUrl || null,
    latitude: raw.latitude,
    longitude: raw.longitude,
    speedKmh: raw.speedKmh,
    bearing: raw.bearing,
    ignition: raw.ignition,
    positionDescription: raw.positionDescription,
    eventTs: raw.eventTs,
    apiOdometerKm: raw.apiOdometerKm,
    manualOdometerKm: custom?.manualOdometerKm ?? null,
    totalKmRun,
    primaryAlertKm,
    primaryDueKm,
    primaryKmRun,
    almostReached5000,
    needsOilChange,
    highestSeverity,
    maintenance,
  };
}

export const CARTRACK_SETTINGS_VERSION_KEY = "cartrack:settingsVersion";
export const CARTRACK_BROADCAST_CHANNEL = "ruijie-cartrack-settings";
export const CARTRACK_SETTINGS_EVENT = "cartrack-settings:updated";

export function notifyCartrackSettingsUpdated(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(CARTRACK_SETTINGS_VERSION_KEY, String(Date.now()));
  } catch {
    // ignore storage quota errors
  }
  window.dispatchEvent(new Event(CARTRACK_SETTINGS_EVENT));
  try {
    const bc = new BroadcastChannel(CARTRACK_BROADCAST_CHANNEL);
    bc.postMessage({ type: "updated" });
    bc.close();
  } catch {
    // BroadcastChannel optional
  }
}

export function readCartrackSettingsVersion(): string {
  if (typeof window === "undefined") return "";
  try {
    return localStorage.getItem(CARTRACK_SETTINGS_VERSION_KEY) || "";
  } catch {
    return "";
  }
}
