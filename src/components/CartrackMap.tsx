"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Map as LeafletMap, Layer, LayerGroup } from "leaflet";
import "leaflet/dist/leaflet.css";
import type { LiveCartrackVehicle } from "@/lib/cartrack-types";

type LeafletModule = typeof import("leaflet");

const TOUR_INTERVAL_MS = 15_000;
const TOUR_FOCUS_ZOOM = 15;
const FLY_DURATION_S = 1.4;

function isVehicleMoving(v: LiveCartrackVehicle): boolean {
  return v.ignition === true || (v.speedKmh != null && v.speedKmh > 0);
}

function getVehicleStatusColor(v: LiveCartrackVehicle): {
  border: string;
  label: string;
} {
  if (v.highestSeverity === "overdue") {
    return { border: "#dc2626", label: "Overdue" };
  }
  if (v.highestSeverity === "warning" || v.almostReached5000) {
    return { border: "#f97316", label: "Nearly overdue" };
  }
  if (isVehicleMoving(v)) {
    return { border: "#16a34a", label: "Moving" };
  }
  return { border: "#2563eb", label: "Parked" };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export default function CartrackMap({
  vehicles,
  selectedKey,
  onSelectVehicle,
  active = true,
}: {
  vehicles: LiveCartrackVehicle[];
  selectedKey: string | null;
  onSelectVehicle?: (vehicleKey: string) => void;
  active?: boolean;
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const layerRef = useRef<LayerGroup | null>(null);
  const leafletRef = useRef<LeafletModule | null>(null);
  const markersByKeyRef = useRef<Map<string, Layer>>(new Map());
  const hasFittedRef = useRef(false);
  const nextTickAtRef = useRef(Date.now() + TOUR_INTERVAL_MS);
  const [ready, setReady] = useState(false);
  const [autoTour, setAutoTour] = useState(true);
  const [tourStep, setTourStep] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [useCssFullscreen, setUseCssFullscreen] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(
    Math.ceil(TOUR_INTERVAL_MS / 1000)
  );

  const mappable = useMemo(
    () =>
      vehicles.filter(
        (
          v
        ): v is LiveCartrackVehicle & { latitude: number; longitude: number } =>
          v.latitude != null &&
          v.longitude != null &&
          Number.isFinite(v.latitude) &&
          Number.isFinite(v.longitude)
      ),
    [vehicles]
  );

  const moving = useMemo(
    () => mappable.filter((v) => isVehicleMoving(v)),
    [mappable]
  );

  const mappableRef = useRef(mappable);
  const movingRef = useRef(moving);
  useEffect(() => {
    mappableRef.current = mappable;
  }, [mappable]);
  useEffect(() => {
    movingRef.current = moving;
  }, [moving]);

  const activeTourStep =
    moving.length > 0 ? tourStep % (moving.length + 1) : 0;
  const activeTourVehicle =
    autoTour && moving.length > 0 && activeTourStep < moving.length
      ? moving[activeTourStep]
      : null;
  const isFitAllPhase =
    moving.length === 0 || (autoTour && activeTourStep === moving.length);
  const highlightedKey = autoTour
    ? activeTourVehicle?.vehicleKey ?? null
    : selectedKey;

  // Initialize Leaflet map once
  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | null = null;
    (async () => {
      const L = (await import("leaflet")).default;
      if (disposed || !containerRef.current) return;
      leafletRef.current = L;
      const map = L.map(containerRef.current, {
        center: [8.4542, 124.6319], // Northern Mindanao / Philippines default
        zoom: 7,
      });
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        keepBuffer: 1,
        updateWhenIdle: true,
        updateWhenZooming: false,
        attribution: "&copy; OpenStreetMap contributors",
      }).addTo(map);
      layerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;
      setReady(true);

      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => {
          if (!disposed && mapRef.current === map) {
            map.invalidateSize({ animate: false });
          }
        });
        observer.observe(containerRef.current);
      }
    })();

    return () => {
      disposed = true;
      setReady(false);
      observer?.disconnect();
      if (mapRef.current) {
        mapRef.current.off();
        mapRef.current.remove();
      }
      mapRef.current = null;
      layerRef.current = null;
      leafletRef.current = null;
      markersByKeyRef.current.clear();
    };
  }, []);

  const flyToAll = useCallback((smooth = true) => {
    const L = leafletRef.current;
    const map = mapRef.current;
    const list = mappableRef.current;
    if (!L || !map || list.length === 0) return;
    if (list.length === 1) {
      if (smooth) {
        map.flyTo([list[0].latitude, list[0].longitude], TOUR_FOCUS_ZOOM, {
          duration: FLY_DURATION_S,
        });
      } else {
        map.setView([list[0].latitude, list[0].longitude], TOUR_FOCUS_ZOOM);
      }
      return;
    }
    const bounds = L.latLngBounds(
      list.map((v) => [v.latitude, v.longitude] as [number, number])
    );
    if (smooth) {
      map.flyToBounds(bounds, {
        padding: [45, 45],
        maxZoom: 15,
        duration: FLY_DURATION_S,
      });
    } else {
      map.fitBounds(bounds, { padding: [45, 45], maxZoom: 15 });
    }
  }, []);

  function handleFitAllClick() {
    if (moving.length > 0) {
      setAutoTour(true);
      setTourStep(moving.length);
      nextTickAtRef.current = Date.now() + TOUR_INTERVAL_MS;
      setSecondsLeft(Math.ceil(TOUR_INTERVAL_MS / 1000));
    }
    flyToAll(true);
  }

  // Update markers whenever live vehicle coordinates refresh
  useEffect(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    const layer = layerRef.current;
    if (!ready || !L || !map || !layer) return;

    layer.clearLayers();
    markersByKeyRef.current.clear();

    for (const v of mappable) {
      const statusColor = getVehicleStatusColor(v);
      const isSelected = v.vehicleKey === highlightedKey;

      let marker: Layer;
      if (v.photoUrl) {
        const size = isSelected ? 48 : 40;
        const icon = L.divIcon({
          className: "",
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
          popupAnchor: [0, -(size / 2)],
          html: `<div style="width:${size}px;height:${size}px;border-radius:9999px;border:4px solid ${statusColor.border};box-shadow:0 3px 10px rgba(0,0,0,0.35);overflow:hidden;background:#ffffff;box-sizing:border-box;"><img src="${escapeHtml(v.photoUrl)}" alt="${escapeHtml(v.displayName)}" style="width:100%;height:100%;object-fit:cover;display:block;" /></div>`,
        });
        marker = L.marker([v.latitude, v.longitude], { icon });
      } else {
        marker = L.circleMarker([v.latitude, v.longitude], {
          radius: isSelected ? 10 : 8,
          fillColor: "#ffffff",
          color: statusColor.border,
          weight: isSelected ? 4 : 3,
          opacity: 1,
          fillOpacity: 1,
        });
      }

      const speedText =
        v.speedKmh != null ? `${Math.round(v.speedKmh)} km/h` : "0 km/h";
      const ignText =
        v.ignition === true ? "ON" : v.ignition === false ? "OFF" : "Unknown";
      const alertLines = v.maintenance
        .filter((m) => m.severity !== "ok")
        .map(
          (m) =>
            `<div style="color:${m.severity === "overdue" ? "#b91c1c" : "#c2410c"};font-weight:600;margin-top:2px;">• ${escapeHtml(m.message)}</div>`
        )
        .join("");

      const photoHeaderHtml = v.photoUrl
        ? `<img src="${escapeHtml(v.photoUrl)}" alt="${escapeHtml(v.displayName)}" style="width:38px;height:38px;border-radius:9999px;object-fit:cover;border:3px solid ${statusColor.border};flex-shrink:0;" />`
        : "";

      const popupHtml = `
        <div style="min-width:220px;font-size:12px;line-height:1.4;">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
            ${photoHeaderHtml}
            <div>
              <div style="font-weight:700;font-size:13px;color:#111827;">${escapeHtml(v.displayName)}</div>
              <div style="color:#6b7280;">${escapeHtml(v.registration)} · ${escapeHtml(v.vehicleTypeName)}</div>
            </div>
          </div>
          <div><strong>Status:</strong> <span style="color:${statusColor.border};font-weight:700;">${escapeHtml(statusColor.label)}</span></div>
          <div><strong>Speed:</strong> ${escapeHtml(speedText)} · <strong>Ignition:</strong> ${escapeHtml(ignText)}</div>
          <div><strong>Total Km Run:</strong> ${v.totalKmRun.toLocaleString()} km</div>
          <div><strong>Coords:</strong> ${v.latitude.toFixed(5)}, ${v.longitude.toFixed(5)}</div>
          ${v.positionDescription ? `<div><strong>Location:</strong> ${escapeHtml(v.positionDescription)}</div>` : ""}
          ${v.eventTs ? `<div style="color:#6b7280;font-size:11px;margin-top:3px;">Updated: ${escapeHtml(v.eventTs)}</div>` : ""}
          ${alertLines}
        </div>
      `;

      marker.bindPopup(popupHtml);
      marker.bindTooltip(
        `${v.displayName}${v.speedKmh && v.speedKmh > 0 ? ` (${Math.round(v.speedKmh)} km/h)` : ""}`,
        {
          permanent: true,
          direction: "top",
          offset: [0, v.photoUrl ? -26 : -12],
          className: "map-vehicle-label",
        }
      );

      marker.on("click", () => {
        setAutoTour(false);
        onSelectVehicle?.(v.vehicleKey);
      });

      marker.addTo(layer);
      markersByKeyRef.current.set(v.vehicleKey, marker);
    }

    if (active && mappable.length > 0 && !hasFittedRef.current) {
      hasFittedRef.current = true;
      if (moving.length === 0) {
        flyToAll(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, active, vehicles, highlightedKey]);

  const hasMoving = moving.length > 0;

  // Re-measure Leaflet cleanly when switching back to the Cartrack tab.
  useEffect(() => {
    if (!ready || !active || !mapRef.current) return;
    mapRef.current.invalidateSize({ animate: false });
    if (mappableRef.current.length > 0 && !hasFittedRef.current) {
      hasFittedRef.current = true;
      if (movingRef.current.length === 0) {
        flyToAll(false);
      }
    }
  }, [ready, active, flyToAll]);

  // 15-second cycle through moving vehicles, then 15s Fit All view, then repeat
  useEffect(() => {
    if (!ready || !active || !autoTour || !hasMoving) return;
    nextTickAtRef.current = Date.now() + TOUR_INTERVAL_MS;
    setSecondsLeft(Math.ceil(TOUR_INTERVAL_MS / 1000));

    const id = window.setInterval(() => {
      if (document.hidden) return;
      nextTickAtRef.current = Date.now() + TOUR_INTERVAL_MS;
      setSecondsLeft(Math.ceil(TOUR_INTERVAL_MS / 1000));
      setTourStep((prev) => {
        const len = movingRef.current.length;
        if (len === 0) return 0;
        return (prev + 1) % (len + 1);
      });
    }, TOUR_INTERVAL_MS);

    return () => window.clearInterval(id);
  }, [ready, active, autoTour, hasMoving]);

  // 1s countdown badge for the tour overlay
  useEffect(() => {
    if (!active || !autoTour || !hasMoving) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      const remain = Math.max(
        0,
        Math.ceil((nextTickAtRef.current - Date.now()) / 1000)
      );
      setSecondsLeft(remain);
    }, 1000);
    return () => window.clearInterval(id);
  }, [active, autoTour, hasMoving]);

  // Animate map camera when the active tour step advances or tab becomes visible
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !active || !map || !autoTour || mappableRef.current.length === 0) return;

    const movingList = movingRef.current;
    if (movingList.length === 0) return;

    const step = tourStep % (movingList.length + 1);
    if (step < movingList.length) {
      const target = movingList[step];
      if (!target) return;
      map.flyTo([target.latitude, target.longitude], TOUR_FOCUS_ZOOM, {
        duration: FLY_DURATION_S,
      });
    } else {
      flyToAll(true);
    }
  }, [ready, active, autoTour, tourStep, moving.length, flyToAll]);

  // Fly smoothly to selected vehicle when chosen manually via Locate button
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !active || !map || !selectedKey) return;
    const target = mappable.find((v) => v.vehicleKey === selectedKey);
    if (!target) return;
    setAutoTour(false);
    map.flyTo([target.latitude, target.longitude], TOUR_FOCUS_ZOOM, {
      duration: 1.0,
    });
    const marker = markersByKeyRef.current.get(selectedKey);
    marker?.openPopup();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, active, selectedKey]);

  // Sync fullscreen state with native browser Fullscreen API + Escape key fallback
  useEffect(() => {
    function onFullscreenChange() {
      const activeEl = document.fullscreenElement;
      const inNativeFs =
        Boolean(activeEl) && activeEl === wrapperRef.current;
      if (!inNativeFs) {
        setIsFullscreen(false);
        setUseCssFullscreen(false);
      } else {
        setIsFullscreen(true);
        setUseCssFullscreen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && useCssFullscreen) {
        setUseCssFullscreen(false);
        setIsFullscreen(false);
      }
    }
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [useCssFullscreen]);

  // Recalculate Leaflet viewport dimensions cleanly whenever fullscreen toggles
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const raf = window.requestAnimationFrame(() => {
      map.invalidateSize({ animate: false });
    });
    const timer = window.setTimeout(() => {
      map.invalidateSize({ animate: false });
    }, 150);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [ready, isFullscreen]);

  const toggleFullscreen = useCallback(async () => {
    const el = wrapperRef.current;
    if (!el) return;
    if (isFullscreen) {
      if (document.fullscreenElement === el && document.exitFullscreen) {
        await document.exitFullscreen().catch(() => {});
      }
      setUseCssFullscreen(false);
      setIsFullscreen(false);
      return;
    }

    if (typeof el.requestFullscreen === "function") {
      try {
        await el.requestFullscreen();
        setIsFullscreen(true);
        setUseCssFullscreen(false);
        return;
      } catch {
        // Fall through to viewport-fixed fullscreen overlay
      }
    }
    setUseCssFullscreen(true);
    setIsFullscreen(true);
  }, [isFullscreen]);

  return (
    <div
      ref={wrapperRef}
      className={
        useCssFullscreen
          ? "fixed inset-0 z-[1200] w-screen h-screen bg-slate-100 isolate"
          : "relative z-0 isolate w-full h-full min-h-[360px]"
      }
    >
      <div ref={containerRef} className="w-full h-full z-0" />

      {/* Live legend & controls overlay */}
      <div className="absolute top-3 right-3 z-[400] flex flex-wrap items-center justify-end gap-1.5">
        <div className="map-hud-surface bg-white/95 backdrop-blur border border-slate-200 rounded-md px-2.5 py-1 text-[11px] font-medium text-slate-700 flex items-center gap-2.5">
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-emerald-600 inline-block" />
            Moving
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-blue-600 inline-block" />
            Parked
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-amber-500 inline-block" />
            Due soon
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-red-600 inline-block" />
            Overdue
          </span>
        </div>
        {mappable.length > 0 && (
          <>
            {moving.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  if (!autoTour) {
                    nextTickAtRef.current = Date.now() + TOUR_INTERVAL_MS;
                    setSecondsLeft(Math.ceil(TOUR_INTERVAL_MS / 1000));
                  }
                  setAutoTour((a) => !a);
                }}
                className={`px-2.5 py-1 text-xs font-medium border rounded-md ${
                  autoTour
                    ? "text-emerald-800 bg-emerald-50/95 border-emerald-300 hover:bg-emerald-100"
                    : "text-slate-700 bg-white/95 border-slate-200 hover:bg-slate-50"
                }`}
              >
                {autoTour ? "Tour: On" : "Resume Tour"}
              </button>
            )}
            <button
              type="button"
              onClick={handleFitAllClick}
              className="map-hud-surface px-2.5 py-1 text-xs font-medium text-slate-700 bg-white/95 border border-slate-200 rounded-md hover:bg-slate-50"
            >
              Fit all ({mappable.length})
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => void toggleFullscreen()}
          title={isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen map view"}
          aria-label={isFullscreen ? "Exit fullscreen map" : "Fullscreen map"}
          className="map-hud-surface px-2.5 py-1 text-xs font-medium text-slate-800 bg-white/95 border border-slate-200 rounded-md hover:bg-slate-50 inline-flex items-center gap-1.5"
        >
          {isFullscreen ? (
            <>
              <svg
                className="w-3.5 h-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M9 9L4 4m0 0v4m0-4h4m7 5l5-5m0 0v4m0-4h-4M9 15l-5 5m0 0v-4m0 4h4m7-5l5 5m0 0v-4m0 4h-4"
                />
              </svg>
              Exit fullscreen
            </>
          ) : (
            <>
              <svg
                className="w-3.5 h-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5v-4m0 4h-4m4 0l-5-5"
                />
              </svg>
              Fullscreen
            </>
          )}
        </button>
      </div>

      {/* Auto-tour status & 15s countdown overlays */}
      {mappable.length > 0 && (
        <div className="map-hud-surface absolute bottom-3 left-3 z-[400] bg-white/95 backdrop-blur border border-slate-200 rounded-md px-3 py-1.5 flex items-center gap-2 text-xs">
          {autoTour && activeTourVehicle ? (
            <>
              <span className="w-2 h-2 rounded-full bg-emerald-600 animate-pulse shrink-0" />
              <span className="font-semibold text-slate-900 truncate max-w-[14rem]">
                {activeTourVehicle.displayName}
                {activeTourVehicle.speedKmh != null &&
                activeTourVehicle.speedKmh > 0
                  ? ` · ${Math.round(activeTourVehicle.speedKmh)} km/h`
                  : ""}
              </span>
              <span className="text-slate-500 font-mono tabular-nums shrink-0">
                {activeTourStep + 1}/{moving.length}
              </span>
            </>
          ) : autoTour && isFitAllPhase ? (
            <>
              <span className="w-2 h-2 rounded-full bg-blue-600 shrink-0" />
              <span className="font-medium text-slate-800">
                {moving.length > 0
                  ? `Overview · ${mappable.length} vehicles`
                  : `Overview · ${mappable.length} parked`}
              </span>
            </>
          ) : (
            <>
              <span className="w-2 h-2 rounded-full bg-slate-400 shrink-0" />
              <span className="text-slate-600">Manual view</span>
            </>
          )}
        </div>
      )}

      {autoTour && moving.length > 0 && (
        <div className="map-hud-surface absolute bottom-7 right-3 z-[400] bg-white/95 border border-slate-200 rounded-md px-2.5 py-1 text-[11px] font-mono tabular-nums font-medium text-slate-700">
          {activeTourStep === moving.length - 1
            ? `Overview in ${secondsLeft}s`
            : activeTourStep === moving.length
              ? `Next moving in ${secondsLeft}s`
              : `Next vehicle in ${secondsLeft}s`}
        </div>
      )}

      {mappable.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center z-[390]">
          <div className="bg-white/90 border border-gray-200 rounded-lg px-4 py-3 text-sm text-gray-600 shadow">
            No live vehicle GPS coordinates yet. Check Cartrack API settings or
            wait for a status ping.
          </div>
        </div>
      )}
    </div>
  );
}
