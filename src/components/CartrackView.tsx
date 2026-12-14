"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { authFetch } from "@/lib/auth-fetch";
import CartrackMap from "@/components/CartrackMap";
import CartrackAccessManager from "@/components/CartrackAccessManager";
import CartrackVehicleEditModal, {
  type VehicleEditSavePayload,
} from "@/components/CartrackVehicleEditModal";
import Modal from "@/components/Modal";
import ToastContainer, { ToastItem } from "@/components/Toast";
import {
  CARTRACK_BROADCAST_CHANNEL,
  CARTRACK_SETTINGS_EVENT,
  notifyCartrackSettingsUpdated,
  readCartrackSettingsVersion,
  type CartrackMaintenanceRule,
  type CartrackVehicleCustomization,
  type CartrackVehicleTypeConfig,
  type LiveCartrackVehicle,
} from "@/lib/cartrack-types";

interface VehicleGroupSummary {
  id: string;
  name: string;
  description: string;
  vehicleKeys: string[];
}

interface CartrackAccessMeta {
  role: "admin" | "branch";
  branchName: string | null;
  canMarkServiced: boolean;
  canEditVehicles: boolean;
  allowedGroupNames: string[];
  email: string;
}

const LIVE_POLL_SECONDS = 15;

function getGMT8Time(): string {
  return (
    new Date().toLocaleString("en-US", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }) + " GMT+8"
  );
}

function getGMT8Date(): string {
  return new Date().toLocaleDateString("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "short",
    day: "numeric",
    weekday: "short",
  });
}

export default function CartrackView({
  isActive = true,
  onAlertCountChange,
}: {
  isActive?: boolean;
  onAlertCountChange?: (count: number) => void;
} = {}) {
  const router = useRouter();

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [configured, setConfigured] = useState(true);
  const [apiError, setApiError] = useState("");
  const [vehicles, setVehicles] = useState<LiveCartrackVehicle[]>([]);
  const [totalFleetKm, setTotalFleetKm] = useState(0);
  const [almostReached5000Count, setAlmostReached5000Count] = useState(0);
  const [maintenanceAlertCount, setMaintenanceAlertCount] = useState(0);
  const [maintenanceRules, setMaintenanceRules] = useState<
    CartrackMaintenanceRule[]
  >([]);
  const [vehicleTypes, setVehicleTypes] = useState<CartrackVehicleTypeConfig[]>(
    []
  );
  const [groups, setGroups] = useState<VehicleGroupSummary[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState("all");
  const [accessMeta, setAccessMeta] = useState<CartrackAccessMeta | null>(null);
  const [accessModalOpen, setAccessModalOpen] = useState(false);
  const [vehicleCustomizations, setVehicleCustomizations] = useState<
    Record<string, CartrackVehicleCustomization>
  >({});
  const [editingVehicle, setEditingVehicle] = useState<{
    customization: CartrackVehicleCustomization;
    apiOdometerKm: number | null;
  } | null>(null);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [countdown, setCountdown] = useState(LIVE_POLL_SECONDS);
  const [currentTime, setCurrentTime] = useState("");
  const [currentDate, setCurrentDate] = useState("");
  const [profileOpen, setProfileOpen] = useState(false);
  const [markingKey, setMarkingKey] = useState<string | null>(null);
  const profileRef = useRef<HTMLDivElement>(null);
  const isActiveRef = useRef(isActive);
  useEffect(() => {
    isActiveRef.current = isActive;
  }, [isActive]);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);

  function pushToast(kind: ToastItem["kind"], message: string) {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, kind, message }]);
    if (kind !== "loading") {
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4500);
    }
    return id;
  }

  function dismissToast(id: number) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  const fetchLive = useCallback(async (force = false) => {
    if (force) setRefreshing(true);
    try {
      const res = await authFetch(
        force ? "/api/cartrack/vehicles?force=1" : "/api/cartrack/vehicles",
        { cache: "no-store" }
      );
      if (res.status === 401) return;
      const data = await res.json();
      if (res.status === 403) {
        setApiError(data.error || "Access denied");
        setVehicles([]);
        return;
      }
      setConfigured(Boolean(data.configured));
      setApiError(data.error || "");
      setVehicles(Array.isArray(data.vehicles) ? data.vehicles : []);
      setTotalFleetKm(
        typeof data.totalFleetKm === "number" ? data.totalFleetKm : 0
      );
      setAlmostReached5000Count(
        typeof data.almostReached5000Count === "number"
          ? data.almostReached5000Count
          : 0
      );
      setMaintenanceAlertCount(
        typeof data.maintenanceAlertCount === "number"
          ? data.maintenanceAlertCount
          : 0
      );
      if (Array.isArray(data.maintenanceRules)) {
        setMaintenanceRules(data.maintenanceRules);
      }
      if (Array.isArray(data.vehicleTypes)) {
        setVehicleTypes(data.vehicleTypes);
      }
      if (Array.isArray(data.groups)) {
        setGroups(data.groups);
      }
      if (
        data.vehicleCustomizations &&
        typeof data.vehicleCustomizations === "object"
      ) {
        setVehicleCustomizations(
          data.vehicleCustomizations as Record<
            string,
            CartrackVehicleCustomization
          >
        );
      }
      if (data.access && typeof data.access === "object") {
        setAccessMeta(data.access as CartrackAccessMeta);
      }
      setCountdown(LIVE_POLL_SECONDS);
    } catch {
      setApiError("Network error fetching live Cartrack data");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let lastVersion = readCartrackSettingsVersion();
    let hiddenTicks = 0;
    void fetchLive(true);

    const poll = window.setInterval(() => {
      const curr = readCartrackSettingsVersion();
      const changed = curr !== "" && curr !== lastVersion;
      if (changed) lastVersion = curr;

      // Poll every 15s when visible, or every 60s when in the background to keep the badge fresh.
      if (!isActiveRef.current && !changed) {
        hiddenTicks = (hiddenTicks + 1) % 4;
        if (hiddenTicks !== 0) return;
      } else {
        hiddenTicks = 0;
      }
      void fetchLive(changed);
    }, LIVE_POLL_SECONDS * 1000);

    const onSettingsSync = () => {
      lastVersion = readCartrackSettingsVersion();
      void fetchLive(true);
    };

    const onFocus = () => {
      const curr = readCartrackSettingsVersion();
      if (curr && curr !== lastVersion) {
        lastVersion = curr;
        void fetchLive(true);
      }
    };

    window.addEventListener(CARTRACK_SETTINGS_EVENT, onSettingsSync);
    window.addEventListener("focus", onFocus);
    window.addEventListener("storage", onFocus);

    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel(CARTRACK_BROADCAST_CHANNEL);
      bc.onmessage = onSettingsSync;
    } catch {
      // BroadcastChannel optional
    }

    return () => {
      window.clearInterval(poll);
      window.removeEventListener(CARTRACK_SETTINGS_EVENT, onSettingsSync);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("storage", onFocus);
      if (bc) bc.close();
    };
  }, [fetchLive]);

  useEffect(() => {
    const tick = () => {
      setCurrentTime(getGMT8Time());
      setCurrentDate(getGMT8Date());
      setCountdown((c) => (c > 0 ? c - 1 : LIVE_POLL_SECONDS));
    };
    setCurrentTime(getGMT8Time());
    setCurrentDate(getGMT8Date());
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (
        profileRef.current &&
        !profileRef.current.contains(e.target as Node)
      ) {
        setProfileOpen(false);
      }
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  async function handleMarkServiced(
    vehicle: LiveCartrackVehicle,
    ruleId: string,
    ruleName: string
  ) {
    const key = `${vehicle.vehicleKey}:${ruleId}`;
    setMarkingKey(key);
    try {
      const res = await authFetch("/api/settings/cartrack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "markServiced",
          vehicleKey: vehicle.vehicleKey,
          vehicleId: vehicle.vehicleId,
          registration: vehicle.registration,
          ruleId,
          completedAtKm: vehicle.totalKmRun,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        pushToast("error", data.error || "Failed to update maintenance");
        return;
      }
      notifyCartrackSettingsUpdated();
      pushToast(
        "success",
        `Marked "${ruleName}" done for ${vehicle.displayName} at ${vehicle.totalKmRun.toLocaleString()} km`
      );
      await fetchLive(true);
    } catch {
      pushToast("error", "Network error updating maintenance");
    } finally {
      setMarkingKey(null);
    }
  }

  const isBranch = accessMeta?.role === "branch";
  const canMarkServiced = !isBranch || Boolean(accessMeta?.canMarkServiced);
  const canEditVehicles = !isBranch || Boolean(accessMeta?.canEditVehicles);

  function openEditVehicleModal(v: LiveCartrackVehicle) {
    const existing = vehicleCustomizations[v.vehicleKey];
    const fallback: CartrackVehicleCustomization = {
      vehicleKey: v.vehicleKey,
      vehicleId: v.vehicleId,
      registration: v.registration,
      customName: v.customName || "",
      vehicleTypeId: v.vehicleTypeId || vehicleTypes[0]?.id || "sedan",
      manualOdometerKm: v.manualOdometerKm,
      apiOdometerAtManualSave: null,
      customAlertKm: null,
      photoUrl: v.photoUrl,
      lastServiceKmByRule: {},
    };
    setEditingVehicle({
      customization: existing ?? fallback,
      apiOdometerKm: v.apiOdometerKm,
    });
  }

  async function handleSaveVehicleEdit(
    patch: VehicleEditSavePayload
  ): Promise<boolean> {
    try {
      const res = await authFetch("/api/settings/cartrack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "updateVehicle",
          ...patch,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        pushToast("error", data.error || "Failed to update vehicle");
        return false;
      }
      notifyCartrackSettingsUpdated();
      pushToast(
        "success",
        `Updated "${patch.customName || patch.registration}"`
      );
      await fetchLive(true);
      return true;
    } catch {
      pushToast("error", "Network error updating vehicle");
      return false;
    }
  }

  const selectedGroup = useMemo(
    () => groups.find((g) => g.id === selectedGroupId) ?? null,
    [groups, selectedGroupId]
  );

  const scopedVehicles = useMemo(() => {
    if (!selectedGroup) return vehicles;
    const allowed = new Set(selectedGroup.vehicleKeys);
    return vehicles.filter((v) => allowed.has(v.vehicleKey));
  }, [vehicles, selectedGroup]);

  const allNearLimitCount = useMemo(
    () =>
      vehicles.filter(
        (v) => v.almostReached5000 || v.highestSeverity !== "ok"
      ).length,
    [vehicles]
  );

  const nearLimitVehicles = useMemo(
    () =>
      scopedVehicles.filter(
        (v) => v.almostReached5000 || v.highestSeverity !== "ok"
      ),
    [scopedVehicles]
  );

  useEffect(() => {
    onAlertCountChange?.(allNearLimitCount);
  }, [allNearLimitCount, onAlertCountChange]);

  const filteredVehicles = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return scopedVehicles;
    return scopedVehicles.filter(
      (v) =>
        v.displayName.toLowerCase().includes(q) ||
        v.registration.toLowerCase().includes(q) ||
        v.vehicleTypeName.toLowerCase().includes(q)
    );
  }, [scopedVehicles, search]);

  const displayedTotalKm = selectedGroup
    ? Math.round(
        scopedVehicles.reduce((sum, v) => sum + v.totalKmRun, 0) * 10
      ) / 10
    : totalFleetKm;
  const displayedAlmostCount = selectedGroup
    ? scopedVehicles.filter((v) => v.almostReached5000).length
    : almostReached5000Count;
  const displayedOverdueCount = selectedGroup
    ? scopedVehicles.filter((v) => v.highestSeverity !== "ok").length
    : maintenanceAlertCount;

  const movingCount = scopedVehicles.filter(
    (v) => v.ignition === true || (v.speedKmh != null && v.speedKmh > 0)
  ).length;

  return (
    <div className="min-h-screen w-full bg-gray-100 flex flex-col p-4 gap-4 lg:h-screen lg:overflow-hidden">
      <div className="w-full flex-1 min-h-0 flex flex-col gap-4">
        {/* Header + Tab navigation */}
        <header className="shrink-0 flex flex-wrap justify-between items-center gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-2xl font-bold text-gray-900">
                  Cartrack Fleet Tracking
                </h1>
                {isBranch && accessMeta?.branchName && (
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200">
                    Branch: {accessMeta.branchName}
                  </span>
                )}
              </div>
              <p className="text-sm text-gray-500 mt-1">
                {currentDate}, {currentTime}
              </p>
            </div>
            <nav
              aria-label="Primary dashboard tabs"
              className="inline-flex rounded-lg bg-white border border-gray-200 p-1 shadow-sm"
            >
              {!isBranch && (
                <button
                  type="button"
                  onClick={() => router.push("/dashboard")}
                  className="px-3.5 py-1.5 text-sm font-medium rounded-md text-gray-600 hover:bg-gray-100"
                >
                  Monitoring
                </button>
              )}
              <button
                type="button"
                onClick={() => router.push("/cartrack")}
                className="px-3.5 py-1.5 text-sm font-semibold rounded-md bg-blue-600 text-white inline-flex items-center gap-1.5"
              >
                Cartrack
                {allNearLimitCount > 0 && (
                  <span className="inline-flex items-center justify-center px-1.5 py-0.5 text-[10px] font-bold rounded-full bg-red-600 text-white">
                    {allNearLimitCount}
                  </span>
                )}
              </button>
            </nav>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-gray-500">
              Live API in {countdown}s
            </span>
            <button
              type="button"
              onClick={() => void fetchLive(true)}
              disabled={refreshing}
              className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md shadow-sm hover:bg-gray-50 disabled:opacity-50"
            >
              {refreshing ? "Refreshing..." : "Refresh now"}
            </button>
            {!isBranch && (
              <>
                <button
                  type="button"
                  onClick={() => setAccessModalOpen(true)}
                  className="px-4 py-2 text-sm font-medium text-emerald-700 bg-white border border-emerald-600 rounded-md shadow-sm hover:bg-emerald-50"
                >
                  Add Access
                </button>
                <button
                  type="button"
                  onClick={() => router.push("/sites")}
                  className="px-4 py-2 text-sm font-medium text-blue-600 bg-white border border-blue-500 rounded-md shadow-sm hover:bg-blue-50"
                >
                  All sites
                </button>
              </>
            )}
            <div className="relative" ref={profileRef}>
              <button
                type="button"
                onClick={() => setProfileOpen((o) => !o)}
                aria-label="Profile menu"
                className="w-10 h-10 rounded-full bg-transparent text-blue-600 border border-blue-600 flex items-center justify-center hover:bg-blue-50"
              >
                <svg
                  className="w-5 h-5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"
                  />
                </svg>
              </button>
              {profileOpen && (
                <div className="absolute right-0 top-full mt-2 w-56 bg-white border border-gray-200 rounded-md shadow-lg z-20 p-1 space-y-1">
                  {accessMeta?.email && (
                    <div className="px-3 py-2 border-b border-gray-100">
                      <p className="text-xs font-semibold text-gray-900 truncate">
                        {isBranch
                          ? accessMeta.branchName || "Branch User"
                          : "Administrator"}
                      </p>
                      <p className="text-[11px] text-gray-500 truncate">
                        {accessMeta.email}
                      </p>
                    </div>
                  )}
                  {!isBranch && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setProfileOpen(false);
                          router.push("/settings?tab=cartrack");
                        }}
                        className="w-full text-left px-4 py-2 text-sm text-blue-600 bg-transparent rounded hover:bg-blue-50"
                      >
                        Cartrack Settings
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setProfileOpen(false);
                          router.push("/settings");
                        }}
                        className="w-full text-left px-4 py-2 text-sm text-gray-700 bg-transparent rounded hover:bg-gray-50"
                      >
                        All Settings
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setProfileOpen(false);
                      void handleLogout();
                    }}
                    className="w-full text-left px-4 py-2 text-sm text-red-600 bg-transparent rounded hover:bg-red-50"
                  >
                    Logout
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Configuration / API Banners */}
        {!loading && !configured && (
          <div className="shrink-0 bg-blue-50 border border-blue-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-blue-900">
                {isBranch
                  ? "No vehicles assigned to this branch yet"
                  : "Cartrack API credentials are not configured yet"}
              </p>
              <p className="text-xs text-blue-700 mt-0.5">
                {isBranch
                  ? "Ask your administrator to configure Cartrack and assign vehicle groups to this account."
                  : "Enter your Cartrack API username and password in Settings to enable real-time GPS vehicle locations and odometer tracking."}
              </p>
            </div>
            {!isBranch && (
              <button
                type="button"
                onClick={() => router.push("/settings?tab=cartrack")}
                className="px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-md hover:bg-blue-700"
              >
                Configure Cartrack
              </button>
            )}
          </div>
        )}

        {apiError && (
          <div className="shrink-0 bg-red-50 border border-red-200 rounded-lg px-4 py-3 flex items-center justify-between gap-3">
            <p className="text-sm text-red-800 font-medium">{apiError}</p>
            {!isBranch && (
              <button
                type="button"
                onClick={() => router.push("/settings?tab=cartrack")}
                className="px-3 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-300 rounded hover:bg-red-50 shrink-0"
              >
                Check Credentials
              </button>
            )}
          </div>
        )}

        {/* Fleet KPI Summary Card */}
        <div className="shrink-0 bg-white rounded-xl border border-gray-200 shadow-sm px-5 py-4 flex flex-wrap items-center justify-between gap-6">
          <div className="flex flex-wrap gap-x-8 gap-y-3">
            <div>
              <p className="text-3xl font-bold leading-none text-blue-600">
                {scopedVehicles.length}
              </p>
              <p className="text-xs text-gray-500 mt-1.5">Total vehicles</p>
            </div>
            <div>
              <p className="text-3xl font-bold leading-none text-emerald-600">
                {movingCount}
              </p>
              <p className="text-xs text-gray-500 mt-1.5">Active / Moving</p>
            </div>
            <div>
              <p className="text-3xl font-bold leading-none text-gray-900">
                {displayedTotalKm.toLocaleString()} km
              </p>
              <p className="text-xs text-gray-500 mt-1.5">
                Total kilometers run
              </p>
            </div>
            <div>
              <p className="text-3xl font-bold leading-none text-orange-500">
                {displayedAlmostCount}
              </p>
              <p className="text-xs text-gray-500 mt-1.5">
                Almost / Nearly overdue
              </p>
            </div>
            <div>
              <p className="text-3xl font-bold leading-none text-red-600">
                {displayedOverdueCount}
              </p>
              <p className="text-xs text-gray-500 mt-1.5">
                Overdue alerts
              </p>
            </div>
          </div>

          <div className="text-xs text-gray-500 flex flex-wrap gap-2">
            {isBranch && accessMeta?.allowedGroupNames && accessMeta.allowedGroupNames.length > 0 && (
              <span className="px-2.5 py-1 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 font-medium">
                Groups: {accessMeta.allowedGroupNames.join(", ")}
              </span>
            )}
            <span className="px-2.5 py-1 rounded bg-gray-100 text-gray-700">
              {vehicleTypes.length} vehicle type(s)
            </span>
            <span className="px-2.5 py-1 rounded bg-gray-100 text-gray-700">
              {maintenanceRules.filter((r) => r.enabled).length} maintenance
              rules active
            </span>
          </div>
        </div>

        {/* Main Content: Live Map + Maintenance & Vehicle Lists */}
        <main className="flex-1 min-h-0 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
          {/* Left: Real-time Exact Vehicle Location Map */}
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden min-h-[360px]">
            <CartrackMap
              vehicles={scopedVehicles}
              selectedKey={selectedKey}
              active={isActive}
              onSelectVehicle={(k) => setSelectedKey(k)}
            />
          </div>

          {/* Right column: Near-5000km & Maintenance Alerts + All Vehicles */}
          <div className="min-h-0 flex flex-col gap-4">
            {/* Panel 1: Vehicles Almost Reached 5,000 km & Other Maintenance */}
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm flex flex-col overflow-hidden max-h-[44%] min-h-[190px]">
              <div className="px-4 py-2.5 border-b border-gray-200 shrink-0 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-gray-900">
                  Needs Maintenance
                  <span className="ml-2 inline-flex items-center px-2 py-0.5 rounded-full bg-orange-100 text-orange-800 text-xs font-semibold">
                    {nearLimitVehicles.length}
                  </span>
                </h2>
                <span className="text-[11px] text-gray-400">
                  4,990+ km &amp; 5,000+ km intervals
                </span>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto list-scroll divide-y divide-gray-100">
                {loading ? (
                  <div className="p-5 text-center text-sm text-gray-500">
                    Loading Cartrack telemetry...
                  </div>
                ) : nearLimitVehicles.length === 0 ? (
                  <div className="p-5 text-center text-sm text-emerald-700">
                    No vehicles have reached their alert threshold (4,990 km)
                    or maintenance interval yet.
                  </div>
                ) : (
                  nearLimitVehicles.map((v) => {
                    const activeAlerts = v.maintenance.filter(
                      (m) => m.severity !== "ok"
                    );
                    return (
                      <div
                        key={v.vehicleKey}
                        className={`p-3 border-l-4 ${
                          v.highestSeverity === "overdue"
                            ? "border-red-500 bg-red-50/40"
                            : "border-orange-500 bg-orange-50/40"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-bold text-gray-900">
                                {v.displayName}
                              </span>
                              <span className="text-xs font-mono text-gray-500">
                                {v.registration}
                              </span>
                              <span className="text-[11px] px-1.5 py-0.5 rounded bg-white border border-gray-200 text-gray-700">
                                {v.vehicleTypeName}
                              </span>
                            </div>
                            <p className="text-xs text-gray-600 mt-0.5">
                              Total Run:{" "}
                              <strong>{v.totalKmRun.toLocaleString()} km</strong>{" "}
                              (Alert at {v.primaryAlertKm.toLocaleString()} km)
                            </p>
                          </div>

                          <button
                            type="button"
                            onClick={() => setSelectedKey(v.vehicleKey)}
                            className="px-2.5 py-1 text-xs font-medium text-blue-600 bg-white border border-blue-500 rounded hover:bg-blue-50 shrink-0"
                          >
                            Locate
                          </button>
                        </div>

                        <div className="mt-2 space-y-1.5">
                          {activeAlerts.map((alert) => {
                            const busy =
                              markingKey === `${v.vehicleKey}:${alert.ruleId}`;
                            return (
                              <div
                                key={alert.ruleId}
                                className="flex flex-wrap items-center justify-between gap-2 text-xs bg-white border border-gray-200 rounded px-2.5 py-1.5"
                              >
                                <span
                                  className={
                                    alert.severity === "overdue"
                                      ? "font-semibold text-red-700"
                                      : "font-semibold text-orange-700"
                                  }
                                >
                                  {alert.message}
                                </span>
                                {canMarkServiced && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() =>
                                      void handleMarkServiced(
                                        v,
                                        alert.ruleId,
                                        alert.ruleName
                                      )
                                    }
                                    className="px-2 py-0.5 text-[11px] font-medium text-emerald-700 border border-emerald-500 rounded hover:bg-emerald-50 disabled:opacity-50"
                                  >
                                    {busy ? "Saving..." : "Already Done"}
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Panel 2: Full Vehicle List & Total Kilometers Run */}
            <div className="flex-1 min-h-0 bg-white rounded-xl border border-gray-200 shadow-sm flex flex-col overflow-hidden">
              <div className="px-4 py-2.5 border-b border-gray-200 shrink-0 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-gray-900">
                  Fleet Vehicles &amp; Total Kilometers Run (
                  {filteredVehicles.length})
                </h2>
                <div className="flex flex-wrap items-center gap-2">
                  {groups.length > 0 && (
                    <select
                      value={selectedGroupId}
                      onChange={(e) => setSelectedGroupId(e.target.value)}
                      className="px-2.5 py-1 text-xs border border-gray-300 rounded-md bg-white text-gray-700 focus:outline-none focus:ring-blue-500 focus:border-blue-500"
                      aria-label="Filter by vehicle group"
                    >
                      <option value="all">All Vehicles ({vehicles.length})</option>
                      {groups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name} ({g.vehicleKeys.length})
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search vehicle or type..."
                    className="px-2.5 py-1 text-xs border border-gray-300 rounded-md w-44 focus:outline-none focus:ring-blue-500 focus:border-blue-500"
                  />
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto list-scroll divide-y divide-gray-100">
                {loading ? (
                  <div className="p-6 text-center text-sm text-gray-500">
                    Loading vehicles...
                  </div>
                ) : filteredVehicles.length === 0 ? (
                  <div className="p-6 text-center text-sm text-gray-500">
                    No matching vehicles found.
                  </div>
                ) : (
                  filteredVehicles.map((v) => {
                    const pct = Math.min(
                      100,
                      Math.round((v.primaryKmRun / Math.max(1, v.primaryDueKm)) * 100)
                    );
                    const isMoving =
                      v.ignition === true || (v.speedKmh != null && v.speedKmh > 0);
                    return (
                      <div
                        key={v.vehicleKey}
                        className={`p-3 hover:bg-gray-50 transition-colors ${
                          selectedKey === v.vehicleKey ? "bg-blue-50/70" : ""
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          {v.photoUrl && (
                            <img
                              src={v.photoUrl}
                              alt={v.displayName}
                              className={`w-10 h-10 rounded-full object-cover shrink-0 border-2 ${
                                v.highestSeverity === "overdue"
                                  ? "border-red-600"
                                  : v.highestSeverity === "warning" ||
                                      v.almostReached5000
                                    ? "border-orange-500"
                                    : isMoving
                                      ? "border-green-600"
                                      : "border-blue-600"
                              }`}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-gray-900">
                                {v.displayName}
                              </span>
                              <span className="text-xs font-mono text-gray-500">
                                {v.registration}
                              </span>
                              <span className="text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">
                                {v.vehicleTypeName}
                              </span>
                              <span
                                className={`text-[11px] font-medium px-1.5 py-0.5 rounded ${
                                  isMoving
                                    ? "bg-emerald-100 text-emerald-700"
                                    : "bg-slate-100 text-slate-600"
                                }`}
                              >
                                {isMoving
                                  ? `Moving ${v.speedKmh != null ? `${Math.round(v.speedKmh)} km/h` : ""}`
                                  : "Parked"}
                              </span>
                            </div>

                            {v.positionDescription && (
                              <p className="text-xs text-gray-500 mt-1 truncate">
                                {v.positionDescription}
                              </p>
                            )}

                            <div className="mt-2">
                              <div className="flex items-center justify-between text-xs mb-1">
                                <span className="text-gray-600">
                                  Total run:{" "}
                                  <strong className="text-gray-900">
                                    {v.totalKmRun.toLocaleString()} km
                                  </strong>
                                </span>
                                <span className="text-gray-500">
                                  Oil cycle: {v.primaryKmRun.toLocaleString()} /{" "}
                                  {v.primaryDueKm.toLocaleString()} km
                                </span>
                              </div>
                              <div className="h-1.5 w-full bg-gray-100 rounded-full overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    v.highestSeverity === "overdue"
                                      ? "bg-red-500"
                                      : v.highestSeverity === "warning"
                                        ? "bg-orange-500"
                                        : "bg-emerald-500"
                                  }`}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>

                            {/* Milestone chips */}
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              {v.maintenance.map((m) => (
                                <span
                                  key={m.ruleId}
                                  className={`text-[10px] px-1.5 py-0.5 rounded border ${
                                    m.severity === "overdue"
                                      ? "bg-red-100 text-red-800 border-red-300 font-semibold"
                                      : m.severity === "warning"
                                        ? "bg-orange-100 text-orange-800 border-orange-300 font-semibold"
                                        : "bg-gray-50 text-gray-600 border-gray-200"
                                  }`}
                                  title={m.message}
                                >
                                  {m.ruleName}: {m.kmSinceService.toLocaleString()} /{" "}
                                  {m.dueKm.toLocaleString()} km
                                </span>
                              ))}
                            </div>
                          </div>

                          <div className="shrink-0 flex flex-col items-end gap-1.5">
                            <div className="flex items-center gap-1.5">
                              {canEditVehicles && (
                                <button
                                  type="button"
                                  onClick={() => openEditVehicleModal(v)}
                                  className="px-2.5 py-1 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded hover:bg-gray-50"
                                >
                                  Edit
                                </button>
                              )}
                              {v.latitude != null && v.longitude != null && (
                                <button
                                  type="button"
                                  onClick={() => setSelectedKey(v.vehicleKey)}
                                  className="px-2.5 py-1 text-xs font-medium text-blue-600 bg-white border border-blue-500 rounded hover:bg-blue-50"
                                >
                                  Locate
                                </button>
                              )}
                            </div>
                            {canMarkServiced && (() => {
                              const oilMaint =
                                v.maintenance.find((m) => m.ruleId === "change-oil") ||
                                v.maintenance[0];
                              if (!oilMaint) return null;
                              const busy =
                                markingKey === `${v.vehicleKey}:${oilMaint.ruleId}`;
                              return (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleMarkServiced(
                                      v,
                                      oilMaint.ruleId,
                                      oilMaint.ruleName
                                    )
                                  }
                                  className="px-2.5 py-1 text-xs font-medium text-emerald-700 bg-white border border-emerald-600 rounded hover:bg-emerald-50 disabled:opacity-50"
                                >
                                  {busy ? "Saving..." : "Already Change Oil"}
                                </button>
                              );
                            })()}
                            {v.eventTs && (
                              <span className="text-[10px] text-gray-400">
                                {v.eventTs}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </main>
      </div>

      <CartrackVehicleEditModal
        open={Boolean(editingVehicle)}
        vehicle={editingVehicle?.customization ?? null}
        apiOdometerKm={editingVehicle?.apiOdometerKm ?? null}
        vehicleTypes={vehicleTypes}
        maintenanceRules={maintenanceRules}
        onClose={() => setEditingVehicle(null)}
        onSave={handleSaveVehicleEdit}
        onError={(msg) => pushToast("error", msg)}
      />

      <Modal
        open={accessModalOpen}
        title="Cartrack Branch Access & Vehicle Groups"
        onClose={() => setAccessModalOpen(false)}
      >
        <CartrackAccessManager
          compact
          onUpdated={() => {
            void fetchLive(true);
          }}
        />
      </Modal>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
