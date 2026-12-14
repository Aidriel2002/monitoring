"use client";

import { useEffect, useRef, useState } from "react";
import { authFetch } from "@/lib/auth-fetch";
import Modal from "@/components/Modal";
import ToastContainer, { ToastItem } from "@/components/Toast";
import {
  CARTRACK_REGIONAL_PRESETS,
  DEFAULT_CARTRACK_BASE_URL,
  DEFAULT_MAINTENANCE_RULES,
  DEFAULT_VEHICLE_TYPES,
  buildVehicleKey,
  evaluateVehicleMaintenance,
  notifyCartrackSettingsUpdated,
  type CartrackMaintenanceRule,
  type CartrackPublicConfig,
  type CartrackVehicleCustomization,
  type CartrackVehicleTypeConfig,
} from "@/lib/cartrack-types";

const INPUT_CLASS =
  "mt-1 block w-full px-3 py-2 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-blue-500 focus:border-blue-500 text-sm bg-white";

/** Resize uploaded vehicle photo to a small JPEG avatar so Supabase config stays tiny. */
async function compressVehiclePhoto(file: File): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed to read image file"));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Unsupported image format"));
    el.src = dataUrl;
  });

  const maxSize = 160;
  const scale = Math.min(1, maxSize / Math.max(img.width || 1, img.height || 1));
  const w = Math.max(1, Math.round((img.width || maxSize) * scale));
  const h = Math.max(1, Math.round((img.height || maxSize) * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.8);
}

export default function CartrackSettings() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [baseUrl, setBaseUrl] = useState(DEFAULT_CARTRACK_BASE_URL);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [hasPassword, setHasPassword] = useState(false);

  const [vehicleTypes, setVehicleTypes] = useState<CartrackVehicleTypeConfig[]>(
    () => DEFAULT_VEHICLE_TYPES.map((t) => ({ ...t }))
  );
  const [maintenanceRules, setMaintenanceRules] = useState<
    CartrackMaintenanceRule[]
  >(() => DEFAULT_MAINTENANCE_RULES.map((r) => ({ ...r })));
  const [vehicles, setVehicles] = useState<
    Record<string, CartrackVehicleCustomization>
  >({});

  /** Live API odometers by vehicleKey straight from Cartrack API. */
  const [liveApiOdometers, setLiveApiOdometers] = useState<
    Record<string, number | null>
  >({});

  /** Edit Vehicle modal state (replaces inline Delete button). */
  const [editingVehicleKey, setEditingVehicleKey] = useState<string | null>(
    null
  );
  const [editCustomName, setEditCustomName] = useState("");
  const [editVehicleTypeId, setEditVehicleTypeId] = useState("");
  const [editCustomAlertKm, setEditCustomAlertKm] = useState("");
  const [editPhotoUrl, setEditPhotoUrl] = useState<string | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [editAlreadyOilAtKm, setEditAlreadyOilAtKm] = useState("");
  const [editLastServiceMap, setEditLastServiceMap] = useState<
    Record<string, number>
  >({});

  const [markingActionKey, setMarkingActionKey] = useState<string | null>(null);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);

  function pushToast(kind: ToastItem["kind"], message: string): number {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, kind, message }]);
    if (kind !== "loading") {
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4500);
    }
    return id;
  }

  function updateToast(id: number, kind: ToastItem["kind"], message: string) {
    setToasts((prev) =>
      prev.map((t) => (t.id === id ? { ...t, kind, message } : t))
    );
    if (kind !== "loading") {
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4500);
    }
  }

  function dismissToast(id: number) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  function applyConfig(cfg: CartrackPublicConfig) {
    setBaseUrl(cfg.baseUrl || DEFAULT_CARTRACK_BASE_URL);
    setUsername(cfg.username || "");
    setHasPassword(Boolean(cfg.hasPassword));
    setPassword("");
    if (Array.isArray(cfg.vehicleTypes)) {
      setVehicleTypes(cfg.vehicleTypes);
    }
    if (Array.isArray(cfg.maintenanceRules)) {
      setMaintenanceRules(cfg.maintenanceRules);
    }
    setVehicles(cfg.vehicles || {});
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await authFetch("/api/settings/cartrack", {
          cache: "no-store",
        });
        const data = await res.json();
        if (!cancelled && res.ok && data.config) {
          applyConfig(data.config as CartrackPublicConfig);
          if (data.config.username && data.config.hasPassword) {
            const liveRes = await authFetch("/api/cartrack/vehicles", {
              cache: "no-store",
            });
            const liveData = await liveRes.json();
            if (!cancelled && liveRes.ok && Array.isArray(liveData.vehicles)) {
              const map: Record<string, number | null> = {};
              for (const v of liveData.vehicles) {
                map[v.vehicleKey] = v.apiOdometerKm ?? null;
              }
              setLiveApiOdometers(map);
            }
          }
        }
      } catch {
        // ignore load failures
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function persistConfig(
    next: {
      baseUrl?: string;
      username?: string;
      password?: string;
      vehicleTypes?: CartrackVehicleTypeConfig[];
      maintenanceRules?: CartrackMaintenanceRule[];
      vehicles?: Record<string, CartrackVehicleCustomization>;
    },
    successMessage: string
  ) {
    const toastId = pushToast("loading", "Saving Cartrack settings...");
    try {
      const res = await authFetch("/api/settings/cartrack", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: next.baseUrl ?? baseUrl,
          username: next.username ?? username,
          ...((next.password ?? password).trim()
            ? { password: (next.password ?? password).trim() }
            : {}),
          vehicleTypes: next.vehicleTypes ?? vehicleTypes,
          maintenanceRules: next.maintenanceRules ?? maintenanceRules,
          vehicles: next.vehicles ?? vehicles,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        updateToast(
          toastId,
          "error",
          data.error || "Failed to save Cartrack settings"
        );
        return false;
      }
      if (data.config) {
        applyConfig(data.config as CartrackPublicConfig);
      }
      notifyCartrackSettingsUpdated();
      updateToast(toastId, "success", successMessage);
      return true;
    } catch {
      updateToast(toastId, "error", "Network error saving Cartrack settings");
      return false;
    }
  }

  async function handleSaveAll(e?: React.FormEvent) {
    if (e) e.preventDefault();
    setSaving(true);
    try {
      await persistConfig({}, "Cartrack settings saved");
    } finally {
      setSaving(false);
    }
  }

  async function handleTestAndSync() {
    setTesting(true);
    const toastId = pushToast(
      "loading",
      "Connecting to Cartrack API & syncing vehicles..."
    );
    try {
      const res = await authFetch("/api/settings/cartrack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "test",
          baseUrl,
          username,
          ...(password.trim() ? { password: password.trim() } : {}),
          saveAndSync: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        updateToast(
          toastId,
          "error",
          data.error || "Cartrack connection test failed"
        );
        return;
      }

      if (data.config) {
        applyConfig(data.config as CartrackPublicConfig);
      }
      notifyCartrackSettingsUpdated();
      if (Array.isArray(data.rawVehicles)) {
        const map: Record<string, number | null> = {};
        for (const r of data.rawVehicles) {
          const key = buildVehicleKey(r.registration, r.vehicleId);
          map[key] =
            typeof r.apiOdometerKm === "number" ? r.apiOdometerKm : null;
        }
        setLiveApiOdometers(map);
      }
      updateToast(
        toastId,
        "success",
        `Connected! Synced ${data.count ?? 0} vehicle(s) from Cartrack API.`
      );
    } catch {
      updateToast(toastId, "error", "Network error testing Cartrack API");
    } finally {
      setTesting(false);
    }
  }

  function addVehicleType() {
    const id = `type-${Date.now()}`;
    setVehicleTypes((prev) => [
      ...prev,
      { id, name: "New Vehicle Type", alertKm: 4990, dueKm: 5000 },
    ]);
  }

  function updateVehicleType(
    id: string,
    patch: Partial<CartrackVehicleTypeConfig>
  ) {
    setVehicleTypes((prev) =>
      prev.map((t) => (t.id === id ? { ...t, ...patch } : t))
    );
  }

  async function removeVehicleType(id: string) {
    const nextTypes = vehicleTypes.filter((t) => t.id !== id);
    const fallbackId = nextTypes[0]?.id || "sedan";
    const nextVehicles = { ...vehicles };
    for (const [k, v] of Object.entries(nextVehicles)) {
      if (v.vehicleTypeId === id) {
        nextVehicles[k] = { ...v, vehicleTypeId: fallbackId };
      }
    }
    setVehicleTypes(nextTypes);
    setVehicles(nextVehicles);
    await persistConfig(
      { vehicleTypes: nextTypes, vehicles: nextVehicles },
      "Removed vehicle type"
    );
  }

  function addMaintenanceRule() {
    const id = `maint-${Date.now()}`;
    setMaintenanceRules((prev) => [
      ...prev,
      {
        id,
        name: "Custom Maintenance",
        description: "Tracked by total kilometers run",
        alertKm: 9900,
        dueKm: 10000,
        vehicleTypeId: null,
        useVehicleTypeThreshold: false,
        enabled: true,
      },
    ]);
  }

  function updateMaintenanceRule(
    id: string,
    patch: Partial<CartrackMaintenanceRule>
  ) {
    setMaintenanceRules((prev) =>
      prev.map((r) => (r.id === id ? { ...r, ...patch } : r))
    );
  }

  async function removeMaintenanceRule(id: string) {
    const nextRules = maintenanceRules.filter((r) => r.id !== id);
    setMaintenanceRules(nextRules);
    await persistConfig(
      { maintenanceRules: nextRules },
      "Removed maintenance alert rule"
    );
  }

  function openEditVehicle(v: CartrackVehicleCustomization) {
    const primaryRule =
      maintenanceRules.find(
        (r) => r.id === "change-oil" || r.useVehicleTypeThreshold
      ) || maintenanceRules[0];
    const lastOil =
      primaryRule && v.lastServiceKmByRule?.[primaryRule.id] != null
        ? String(v.lastServiceKmByRule[primaryRule.id])
        : "";
    setEditingVehicleKey(v.vehicleKey);
    setEditCustomName(v.customName);
    setEditVehicleTypeId(v.vehicleTypeId || vehicleTypes[0]?.id || "sedan");
    setEditCustomAlertKm(
      v.customAlertKm != null ? String(v.customAlertKm) : ""
    );
    setEditPhotoUrl(v.photoUrl || null);
    setEditAlreadyOilAtKm(lastOil);
    setEditLastServiceMap({ ...(v.lastServiceKmByRule || {}) });
  }

  async function handlePhotoSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      pushToast("error", "Please choose an image file (PNG, JPG, WebP).");
      return;
    }
    setUploadingPhoto(true);
    try {
      const compressed = await compressVehiclePhoto(file);
      setEditPhotoUrl(compressed);
    } catch (err) {
      pushToast(
        "error",
        err instanceof Error ? err.message : "Failed to process vehicle photo"
      );
    } finally {
      setUploadingPhoto(false);
    }
  }

  function closeEditVehicle() {
    setEditingVehicleKey(null);
  }

  async function saveEditVehicle(e: React.FormEvent) {
    e.preventDefault();
    if (!editingVehicleKey) return;
    const existing = vehicles[editingVehicleKey];
    if (!existing) return;

    const customAlertParsed =
      editCustomAlertKm.trim() !== "" &&
      Number.isFinite(Number(editCustomAlertKm))
        ? Math.max(1, Number(editCustomAlertKm))
        : null;

    const nextLastMap = { ...editLastServiceMap };
    const primaryRule =
      maintenanceRules.find(
        (r) => r.id === "change-oil" || r.useVehicleTypeThreshold
      ) || maintenanceRules[0];
    if (primaryRule && editAlreadyOilAtKm.trim() !== "") {
      const parsedOilAt = Number(editAlreadyOilAtKm);
      if (Number.isFinite(parsedOilAt) && parsedOilAt >= 0) {
        nextLastMap[primaryRule.id] = Math.round(parsedOilAt * 10) / 10;
      }
    }

    const nextVehicles: Record<string, CartrackVehicleCustomization> = {
      ...vehicles,
      [editingVehicleKey]: {
        ...existing,
        customName: editCustomName.trim(),
        vehicleTypeId: editVehicleTypeId || existing.vehicleTypeId,
        manualOdometerKm: null,
        apiOdometerAtManualSave: null,
        customAlertKm: customAlertParsed,
        photoUrl: editPhotoUrl,
        lastServiceKmByRule: nextLastMap,
      },
    };
    setVehicles(nextVehicles);
    const ok = await persistConfig(
      { vehicles: nextVehicles },
      `Updated "${editCustomName.trim() || existing.registration}"`
    );
    if (ok) closeEditVehicle();
  }

  async function handleMarkServiced(
    v: CartrackVehicleCustomization,
    ruleId: string,
    ruleName: string
  ) {
    const apiOdo = liveApiOdometers[v.vehicleKey] ?? 0;
    const actionKey = `${v.vehicleKey}:${ruleId}`;
    setMarkingActionKey(actionKey);
    const toastId = pushToast(
      "loading",
      `Recording "${ruleName}" for ${v.customName || v.registration}...`
    );

    try {
      const res = await authFetch("/api/settings/cartrack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "markServiced",
          vehicleKey: v.vehicleKey,
          vehicleId: v.vehicleId,
          registration: v.registration,
          ruleId,
          completedAtKm: apiOdo,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        updateToast(
          toastId,
          "error",
          data.error || "Failed to record maintenance"
        );
        return;
      }
      if (data.config) {
        applyConfig(data.config as CartrackPublicConfig);
      }
      notifyCartrackSettingsUpdated();
      if (editingVehicleKey === v.vehicleKey) {
        setEditLastServiceMap((prev) => ({
          ...prev,
          [ruleId]: Math.round(apiOdo * 10) / 10,
        }));
      }
      updateToast(
        toastId,
        "success",
        `Recorded "${ruleName}" done at ${apiOdo.toLocaleString()} km`
      );
    } catch {
      updateToast(toastId, "error", "Network error updating maintenance");
    } finally {
      setMarkingActionKey(null);
    }
  }

  if (loading) {
    return (
      <div className="bg-white shadow rounded-lg p-6 text-center text-gray-500">
        Loading Cartrack settings...
      </div>
    );
  }

  const vehicleList = Object.values(vehicles).sort((a, b) =>
    (a.customName || a.registration).localeCompare(
      b.customName || b.registration
    )
  );

  const oilRule =
    maintenanceRules.find(
      (r) => r.id === "change-oil" || r.useVehicleTypeThreshold
    ) || maintenanceRules[0];

  const editingVehicle = editingVehicleKey
    ? vehicles[editingVehicleKey] ?? null
    : null;

  return (
    <div className="space-y-6">
      {/* 1. Cartrack API Credentials */}
      <div className="bg-white shadow rounded-lg p-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-gray-200 pb-4 mb-5">
          <div>
            <h2 className="text-xl font-semibold text-gray-900">
              Cartrack Fleet API Credentials
            </h2>
            <p className="text-xs text-gray-500 mt-1">
              Uses Cartrack REST API (HTTP Basic Auth) for real-time GPS
              location &amp; live API odometer tracking. Live telemetry stays in
              memory so your Supabase database is never stressed.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handleTestAndSync()}
              disabled={testing}
              className="px-4 py-2 text-sm font-medium text-blue-600 bg-white border border-blue-600 rounded-md hover:bg-blue-50 disabled:opacity-50"
            >
              {testing ? "Syncing..." : "Test & Sync Vehicles"}
            </button>
            <button
              type="button"
              onClick={() => void handleSaveAll()}
              disabled={saving}
              className="px-4 py-2 text-sm font-medium text-white bg-emerald-600 rounded-md hover:bg-emerald-700 disabled:opacity-50"
            >
              {saving ? "Saving..." : "Save Cartrack Settings"}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-sm font-medium text-gray-700">
              Region / API Base URL
            </label>
            <select
              value={
                CARTRACK_REGIONAL_PRESETS.some((p) => p.url === baseUrl)
                  ? baseUrl
                  : "custom"
              }
              onChange={(e) => {
                if (e.target.value !== "custom") setBaseUrl(e.target.value);
              }}
              className={INPUT_CLASS}
            >
              {CARTRACK_REGIONAL_PRESETS.map((p) => (
                <option key={p.url} value={p.url}>
                  {p.label}
                </option>
              ))}
              <option value="custom">Custom URL</option>
            </select>
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://fleetapi-ph.cartrack.com"
              className={`${INPUT_CLASS} font-mono text-xs`}
            />
            <p className="text-[11px] text-gray-400 mt-1">
              HTTPS *.cartrack.com domains only
            </p>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700">
              Cartrack API Username
            </label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="e.g. account_username"
              autoComplete="off"
              className={INPUT_CLASS}
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700">
              Cartrack API Password / API Key
            </label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={
                hasPassword
                  ? "•••••••• (saved — enter new to change)"
                  : "Enter Cartrack API key / password"
              }
              autoComplete="new-password"
              className={INPUT_CLASS}
            />
            {hasPassword && (
              <p className="text-xs text-emerald-600 mt-1">
                Password / API key is saved
              </p>
            )}
          </div>
        </div>
      </div>

      {/* 2. Vehicle Types & Alert Kilometers */}
      <div className="bg-white shadow rounded-lg p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h3 className="text-lg font-semibold text-gray-900">
              Vehicle Types &amp; Alert Kilometers
            </h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Configure different oil-change alert thresholds (default 4,990 km
              before 5,000 km) for each vehicle type.
            </p>
          </div>
          <button
            type="button"
            onClick={addVehicleType}
            className="px-3 py-1.5 text-xs font-medium text-blue-600 bg-white border border-blue-600 rounded hover:bg-blue-50"
          >
            + Add Vehicle Type
          </button>
        </div>

        {vehicleTypes.length === 0 ? (
          <div className="p-4 text-center text-sm text-gray-500 border border-dashed border-gray-300 rounded-lg">
            No custom vehicle types configured. Click{" "}
            <strong>+ Add Vehicle Type</strong> to add one.
          </div>
        ) : (
          <div className="space-y-2">
            {vehicleTypes.map((vt) => (
              <div
                key={vt.id}
                className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end border border-gray-200 rounded-lg p-3 bg-gray-50/70"
              >
                <div className="sm:col-span-5">
                  <label className="block text-xs font-medium text-gray-600">
                    Vehicle Type Name
                  </label>
                  <input
                    type="text"
                    value={vt.name}
                    onChange={(e) =>
                      updateVehicleType(vt.id, { name: e.target.value })
                    }
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="sm:col-span-3">
                  <label className="block text-xs font-medium text-gray-600">
                    Alert Kilometers (km)
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={vt.alertKm}
                    onChange={(e) =>
                      updateVehicleType(vt.id, {
                        alertKm: Math.max(1, Number(e.target.value) || 4990),
                      })
                    }
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="sm:col-span-3">
                  <label className="block text-xs font-medium text-gray-600">
                    Target Due (km)
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={vt.dueKm}
                    onChange={(e) =>
                      updateVehicleType(vt.id, {
                        dueKm: Math.max(1, Number(e.target.value) || 5000),
                      })
                    }
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="sm:col-span-1 flex justify-end">
                  <button
                    type="button"
                    onClick={() => void removeVehicleType(vt.id)}
                    className="px-2.5 py-2 text-xs font-medium text-red-600 bg-white border border-red-300 rounded hover:bg-red-50"
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. Vehicles List (API Odometer + Edit + Already Change Oil / Other Maintenance) */}
      <div className="bg-white shadow rounded-lg p-6">
        <div className="mb-4">
          <h3 className="text-lg font-semibold text-gray-900">
            Vehicles ({vehicleList.length})
          </h3>
          <p className="text-xs text-gray-500 mt-0.5">
            Odometer values come directly from your Cartrack API. Click{" "}
            <strong>Edit</strong> to customize the vehicle name or type, or
            record completed maintenance.
          </p>
        </div>

        {vehicleList.length === 0 ? (
          <div className="p-6 text-center text-sm text-gray-500 border border-dashed border-gray-300 rounded-lg">
            No vehicles synced yet. Enter your Cartrack API credentials above
            and click <strong>Test &amp; Sync Vehicles</strong>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-200 text-sm">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-3 py-2 text-left text-xs font-semibold text-gray-600">
                    Plate / ID
                  </th>
                  <th className="px-3 py-2 text-left text-xs font-semibold text-gray-600">
                    Vehicle Name
                  </th>
                  <th className="px-3 py-2 text-left text-xs font-semibold text-gray-600">
                    Vehicle Type
                  </th>
                  <th className="px-3 py-2 text-left text-xs font-semibold text-gray-600">
                    Odometer (Cartrack API)
                  </th>
                  <th className="px-3 py-2 text-left text-xs font-semibold text-gray-600">
                    Maintenance Status
                  </th>
                  <th className="px-3 py-2 text-right text-xs font-semibold text-gray-600">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 bg-white">
                {vehicleList.map((v) => {
                  const apiOdo = liveApiOdometers[v.vehicleKey] ?? null;
                  const vt = vehicleTypes.find((t) => t.id === v.vehicleTypeId);
                  const evaluated = evaluateVehicleMaintenance(
                    {
                      vehicleId: v.vehicleId ?? null,
                      registration: v.registration,
                      latitude: null,
                      longitude: null,
                      speedKmh: null,
                      bearing: null,
                      ignition: null,
                      positionDescription: null,
                      eventTs: null,
                      apiOdometerKm: apiOdo,
                    },
                    {
                      baseUrl,
                      username,
                      password: "",
                      vehicleTypes,
                      maintenanceRules,
                      vehicles,
                      updatedAt: "",
                    }
                  );

                  return (
                    <tr key={v.vehicleKey}>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="font-mono font-semibold text-gray-900">
                          {v.registration}
                        </div>
                        {v.vehicleId && (
                          <div className="text-[11px] text-gray-400">
                            ID: {v.vehicleId}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2.5">
                          {v.photoUrl ? (
                            <img
                              src={v.photoUrl}
                              alt={v.customName || v.registration}
                              className="w-8 h-8 rounded-full object-cover border border-gray-300 shrink-0"
                            />
                          ) : (
                            <span className="w-8 h-8 rounded-full bg-gray-100 border border-gray-200 flex items-center justify-center text-[10px] font-bold text-gray-500 shrink-0">
                              {(v.customName || v.registration).slice(0, 2)}
                            </span>
                          )}
                          <div>
                            <div className="font-medium text-gray-900">
                              {v.customName || v.registration}
                            </div>
                            {v.customName && v.customName !== v.registration && (
                              <div className="text-[11px] text-gray-400">
                                Plate: {v.registration}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap text-gray-700">
                        {vt
                          ? `${vt.name} (${(v.customAlertKm ?? vt.alertKm).toLocaleString()} km)`
                          : evaluated.vehicleTypeName}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap font-mono font-semibold text-gray-900">
                        {apiOdo != null ? `${apiOdo.toLocaleString()} km` : "—"}
                      </td>
                      <td className="px-3 py-2.5">
                        {evaluated.maintenance.length === 0 ? (
                          <span className="text-xs text-gray-400">
                            No active rules
                          </span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {evaluated.maintenance.slice(0, 2).map((m) => (
                              <span
                                key={m.ruleId}
                                className={`text-[11px] px-1.5 py-0.5 rounded border ${
                                  m.severity === "overdue"
                                    ? "bg-red-100 text-red-800 border-red-300 font-semibold"
                                    : m.severity === "warning"
                                      ? "bg-amber-100 text-amber-800 border-amber-300 font-semibold"
                                      : "bg-gray-50 text-gray-600 border-gray-200"
                                }`}
                              >
                                {m.ruleName}: {m.kmSinceService.toLocaleString()}{" "}
                                / {m.dueKm.toLocaleString()} km
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => openEditVehicle(v)}
                            className="px-2.5 py-1 text-xs font-medium text-blue-600 bg-white border border-blue-600 rounded hover:bg-blue-50"
                          >
                            Edit
                          </button>
                          {oilRule && (
                            <button
                              type="button"
                              disabled={
                                markingActionKey ===
                                `${v.vehicleKey}:${oilRule.id}`
                              }
                              onClick={() =>
                                void handleMarkServiced(
                                  v,
                                  oilRule.id,
                                  oilRule.name
                                )
                              }
                              className="px-2.5 py-1 text-xs font-medium text-emerald-700 bg-white border border-emerald-600 rounded hover:bg-emerald-50 disabled:opacity-50"
                              title="Mark Change Oil as completed at current Cartrack API odometer"
                            >
                              {markingActionKey ===
                              `${v.vehicleKey}:${oilRule.id}`
                                ? "Saving..."
                                : "Already Change Oil"}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 4. Additional Maintenance Rules (5,000+ km & Custom) */}
      <div className="bg-white shadow rounded-lg p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h3 className="text-lg font-semibold text-gray-900">
              Kilometer-Tracked Maintenance Schedule ({maintenanceRules.length})
            </h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Track Change Oil at 4,990 / 5,000 km plus 10,000 km, 15,000 km,
              20,000 km, and any custom maintenance milestones using total
              kilometers run from the Cartrack API.
            </p>
          </div>
          <button
            type="button"
            onClick={addMaintenanceRule}
            className="px-3 py-1.5 text-xs font-medium text-emerald-700 bg-white border border-emerald-600 rounded hover:bg-emerald-50"
          >
            + Add Maintenance
          </button>
        </div>

        {maintenanceRules.length === 0 ? (
          <div className="p-4 text-center text-sm text-gray-500 border border-dashed border-gray-300 rounded-lg">
            No maintenance alerts configured. Click{" "}
            <strong>+ Add Maintenance</strong> to add one.
          </div>
        ) : (
          <div className="space-y-3">
            {maintenanceRules.map((rule) => (
              <div
                key={rule.id}
                className="border border-gray-200 rounded-lg p-3.5 bg-gray-50/70 space-y-2"
              >
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                  <div className="sm:col-span-4">
                    <label className="block text-xs font-medium text-gray-600">
                      Maintenance Name
                    </label>
                    <input
                      type="text"
                      value={rule.name}
                      onChange={(e) =>
                        updateMaintenanceRule(rule.id, { name: e.target.value })
                      }
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-gray-600">
                      Alert At (km)
                    </label>
                    <input
                      type="number"
                      min={1}
                      disabled={Boolean(rule.useVehicleTypeThreshold)}
                      value={rule.alertKm}
                      onChange={(e) =>
                        updateMaintenanceRule(rule.id, {
                          alertKm: Math.max(1, Number(e.target.value) || 4990),
                        })
                      }
                      className={`${INPUT_CLASS} disabled:bg-gray-100 disabled:text-gray-400`}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-gray-600">
                      Due At (km)
                    </label>
                    <input
                      type="number"
                      min={1}
                      disabled={Boolean(rule.useVehicleTypeThreshold)}
                      value={rule.dueKm}
                      onChange={(e) =>
                        updateMaintenanceRule(rule.id, {
                          dueKm: Math.max(1, Number(e.target.value) || 5000),
                        })
                      }
                      className={`${INPUT_CLASS} disabled:bg-gray-100 disabled:text-gray-400`}
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label className="block text-xs font-medium text-gray-600">
                      Applies To Vehicle Type
                    </label>
                    <select
                      value={rule.vehicleTypeId || ""}
                      onChange={(e) =>
                        updateMaintenanceRule(rule.id, {
                          vehicleTypeId: e.target.value || null,
                        })
                      }
                      className={INPUT_CLASS}
                    >
                      <option value="">All vehicle types</option>
                      {vehicleTypes.map((vt) => (
                        <option key={vt.id} value={vt.id}>
                          {vt.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-1 flex justify-end">
                    <button
                      type="button"
                      onClick={() => void removeMaintenanceRule(rule.id)}
                      className="px-2.5 py-2 text-xs font-medium text-red-600 bg-white border border-red-300 rounded hover:bg-red-50"
                    >
                      Delete
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <input
                    type="text"
                    value={rule.description}
                    onChange={(e) =>
                      updateMaintenanceRule(rule.id, {
                        description: e.target.value,
                      })
                    }
                    placeholder="Notes / service checklist"
                    className="flex-1 min-w-[220px] px-2.5 py-1 border border-gray-200 rounded text-xs bg-white"
                  />
                  <div className="flex items-center gap-4 text-xs text-gray-700">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(rule.useVehicleTypeThreshold)}
                        onChange={(e) =>
                          updateMaintenanceRule(rule.id, {
                            useVehicleTypeThreshold: e.target.checked,
                          })
                        }
                        className="rounded border-gray-300"
                      />
                      Follow vehicle type alert km
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        onChange={(e) =>
                          updateMaintenanceRule(rule.id, {
                            enabled: e.target.checked,
                          })
                        }
                        className="rounded border-gray-300"
                      />
                      Enabled
                    </label>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="mt-5 flex justify-end">
          <button
            type="button"
            onClick={() => void handleSaveAll()}
            disabled={saving}
            className="px-5 py-2 text-sm font-medium text-white bg-emerald-600 rounded-md hover:bg-emerald-700 disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save Cartrack Settings"}
          </button>
        </div>
      </div>

      {/* Edit Vehicle Modal */}
      <Modal
        open={Boolean(editingVehicle)}
        title={`Edit Vehicle — ${editingVehicle?.customName || editingVehicle?.registration || ""}`}
        onClose={closeEditVehicle}
      >
        {editingVehicle && (
          <form onSubmit={saveEditVehicle} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-gray-50 border border-gray-200 rounded-lg p-3 text-xs">
              <div>
                <span className="text-gray-500">Registration / Plate:</span>{" "}
                <strong className="font-mono text-gray-900">
                  {editingVehicle.registration}
                </strong>
              </div>
              <div>
                <span className="text-gray-500">Cartrack API Odometer:</span>{" "}
                <strong className="font-mono text-gray-900">
                  {liveApiOdometers[editingVehicle.vehicleKey] != null
                    ? `${liveApiOdometers[editingVehicle.vehicleKey]!.toLocaleString()} km`
                    : "Waiting for live API"}
                </strong>
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">
                Vehicle Photo (shown on Cartrack Map)
              </label>
              <div className="flex flex-wrap items-center gap-3 p-3 border border-gray-200 rounded-lg bg-gray-50/70">
                {editPhotoUrl ? (
                  <img
                    src={editPhotoUrl}
                    alt={editCustomName || editingVehicle.registration}
                    className="w-14 h-14 rounded-full object-cover border-2 border-gray-300 shrink-0"
                  />
                ) : (
                  <div className="w-14 h-14 rounded-full bg-white border border-dashed border-gray-300 flex items-center justify-center text-xs text-gray-400 shrink-0">
                    No photo
                  </div>
                )}
                <div className="flex-1 min-w-[180px] space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="cursor-pointer px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-500 rounded hover:bg-blue-50">
                      {uploadingPhoto ? "Processing..." : editPhotoUrl ? "Change Photo" : "Upload Photo"}
                      <input
                        type="file"
                        accept="image/*"
                        onChange={(e) => void handlePhotoSelected(e)}
                        className="hidden"
                      />
                    </label>
                    {editPhotoUrl && (
                      <button
                        type="button"
                        onClick={() => setEditPhotoUrl(null)}
                        className="px-2.5 py-1.5 text-xs font-medium text-red-600 bg-white border border-red-300 rounded hover:bg-red-50"
                      >
                        Remove Photo
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] text-gray-500">
                    Border color on map: Green (moving), Blue (parked), Orange (nearly overdue), Red (overdue).
                  </p>
                </div>
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700">
                Custom Vehicle Name
              </label>
              <input
                type="text"
                value={editCustomName}
                onChange={(e) => setEditCustomName(e.target.value)}
                placeholder={editingVehicle.registration}
                className={INPUT_CLASS}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700">
                  Vehicle Type
                </label>
                <select
                  value={editVehicleTypeId}
                  onChange={(e) => setEditVehicleTypeId(e.target.value)}
                  className={INPUT_CLASS}
                >
                  {vehicleTypes.map((vt) => (
                    <option key={vt.id} value={vt.id}>
                      {vt.name} ({vt.alertKm.toLocaleString()} km)
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700">
                  Alert Override (km, optional)
                </label>
                <input
                  type="number"
                  min={1}
                  value={editCustomAlertKm}
                  onChange={(e) => setEditCustomAlertKm(e.target.value)}
                  placeholder="Use vehicle type default"
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            {/* Additional Form: Backdate Oil Change by Odometer */}
            {(() => {
              const apiOdo =
                liveApiOdometers[editingVehicle.vehicleKey] ?? 0;
              const selectedType =
                vehicleTypes.find((t) => t.id === editVehicleTypeId) ||
                vehicleTypes[0];
              const alertStep =
                editCustomAlertKm.trim() !== "" &&
                Number.isFinite(Number(editCustomAlertKm))
                  ? Math.max(1, Number(editCustomAlertKm))
                  : selectedType?.alertKm ?? 4990;
              const dueStep = Math.max(
                selectedType?.dueKm ?? 5000,
                alertStep
              );
              const parsedOilAt =
                editAlreadyOilAtKm.trim() !== "" &&
                Number.isFinite(Number(editAlreadyOilAtKm))
                  ? Math.max(0, Number(editAlreadyOilAtKm))
                  : 0;
              const usedKm =
                apiOdo >= parsedOilAt
                  ? Math.round((apiOdo - parsedOilAt) * 10) / 10
                  : 0;
              const nextAlertOdo =
                Math.round((parsedOilAt + alertStep) * 10) / 10;
              const nextDueOdo =
                Math.round((parsedOilAt + dueStep) * 10) / 10;

              return (
                <div className="border border-emerald-200 bg-emerald-50/50 rounded-lg p-3.5 space-y-2.5">
                  <div>
                    <h4 className="text-sm font-semibold text-emerald-900">
                      Already Changed Oil? (Forgot to Update System)
                    </h4>
                    <p className="text-xs text-emerald-700 mt-0.5">
                      Enter the odometer when the car last changed oil. The km
                      already driven since then ({usedKm.toLocaleString()} km)
                      counts toward the next oil change cycle.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-gray-700">
                      Already change oil at (Odometer km)
                    </label>
                    <div className="mt-1 flex gap-2">
                      <input
                        type="number"
                        min={0}
                        step="0.1"
                        value={editAlreadyOilAtKm}
                        onChange={(e) => {
                          setEditAlreadyOilAtKm(e.target.value);
                          if (oilRule) {
                            const val =
                              e.target.value.trim() === ""
                                ? 0
                                : Math.max(0, Number(e.target.value) || 0);
                            setEditLastServiceMap((prev) => ({
                              ...prev,
                              [oilRule.id]: val,
                            }));
                          }
                        }}
                        placeholder="e.g. 4990 or 15000"
                        className="flex-1 px-3 py-2 border border-gray-300 rounded-md shadow-sm text-sm bg-white font-mono"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const vStr = String(Math.round(apiOdo * 10) / 10);
                          setEditAlreadyOilAtKm(vStr);
                          if (oilRule) {
                            setEditLastServiceMap((prev) => ({
                              ...prev,
                              [oilRule.id]: Math.round(apiOdo * 10) / 10,
                            }));
                          }
                        }}
                        className="px-3 py-2 text-xs font-medium text-emerald-700 bg-white border border-emerald-500 rounded-md hover:bg-emerald-50 shrink-0"
                      >
                        Use API Odo ({apiOdo.toLocaleString()} km)
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1 text-xs">
                    <div className="bg-white border border-emerald-200 rounded px-2.5 py-1.5">
                      <div className="text-gray-500">Used km so far</div>
                      <div className="font-mono font-bold text-gray-900">
                        {usedKm.toLocaleString()} km
                      </div>
                    </div>
                    <div className="bg-white border border-emerald-200 rounded px-2.5 py-1.5">
                      <div className="text-gray-500">Next Alert at</div>
                      <div className="font-mono font-bold text-amber-700">
                        {nextAlertOdo.toLocaleString()} km
                      </div>
                    </div>
                    <div className="bg-white border border-emerald-200 rounded px-2.5 py-1.5">
                      <div className="text-gray-500">New Change Oil Due</div>
                      <div className="font-mono font-bold text-emerald-700">
                        {nextDueOdo.toLocaleString()} km
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {maintenanceRules.filter((r) => r.id !== oilRule?.id).length > 0 && (
              <div className="border-t border-gray-200 pt-3 space-y-2">
                <p className="text-xs font-semibold text-gray-700">
                  Other Maintenance Last-Done Odometer (km)
                </p>
                {maintenanceRules
                  .filter((r) => r.id !== oilRule?.id)
                  .map((r) => {
                    const apiOdo =
                      liveApiOdometers[editingVehicle.vehicleKey] ?? 0;
                    const lastDone = editLastServiceMap[r.id] ?? 0;
                    return (
                      <div
                        key={r.id}
                        className="flex flex-wrap items-center justify-between gap-2 border border-gray-200 rounded p-2 text-xs"
                      >
                        <span className="font-medium text-gray-800">
                          {r.name}
                        </span>
                        <div className="flex items-center gap-2">
                          <input
                            type="number"
                            min={0}
                            step="0.1"
                            value={lastDone}
                            onChange={(e) =>
                              setEditLastServiceMap((prev) => ({
                                ...prev,
                                [r.id]: Math.max(0, Number(e.target.value) || 0),
                              }))
                            }
                            className="w-28 px-2 py-1 border border-gray-300 rounded font-mono"
                            title="Odometer reading when this maintenance was last completed"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setEditLastServiceMap((prev) => ({
                                ...prev,
                                [r.id]: Math.round(apiOdo * 10) / 10,
                              }))
                            }
                            className="px-2 py-1 text-emerald-700 border border-emerald-500 rounded hover:bg-emerald-50"
                          >
                            Set to API ({apiOdo.toLocaleString()} km)
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-gray-200">
              <button
                type="button"
                onClick={closeEditVehicle}
                className="px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-400 rounded-md hover:bg-gray-100"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700"
              >
                Save Vehicle
              </button>
            </div>
          </form>
        )}
      </Modal>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
