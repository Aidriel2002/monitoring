"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Map as LeafletMap,
  CircleMarker,
  LayerGroup,
  Marker,
  TileLayer,
} from "leaflet";
import "leaflet/dist/leaflet.css";

type LeafletModule = typeof import("leaflet");

export type MapSkinId = "standard" | "light" | "dark" | "satellite" | "terrain";

interface MapSkinDef {
  id: MapSkinId;
  label: string;
  url: string;
  subdomains?: string;
  maxZoom: number;
  darkLabels: boolean;
  tileClass?: string;
  attribution: string;
}

const MAP_SKIN_STORAGE_KEY = "monitoring:mapSkin:v1";

const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

const MAP_SKINS: MapSkinDef[] = [
  {
    id: "standard",
    label: "Standard",
    url: OSM_URL,
    maxZoom: 19,
    darkLabels: false,
    attribution: "&copy; OpenStreetMap contributors",
  },
  {
    id: "light",
    label: "Clean Light",
    url: OSM_URL,
    maxZoom: 19,
    darkLabels: false,
    tileClass: "map-tile-light",
    attribution: "&copy; OpenStreetMap contributors",
  },
  {
    id: "dark",
    label: "Dark NOC",
    url: OSM_URL,
    maxZoom: 19,
    darkLabels: true,
    tileClass: "map-tile-dark",
    attribution: "&copy; OpenStreetMap contributors",
  },
  {
    id: "satellite",
    label: "Satellite",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    maxZoom: 19,
    darkLabels: true,
    attribution: "Tiles &copy; Esri",
  },
  {
    id: "terrain",
    label: "Terrain",
    url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
    subdomains: "abc",
    maxZoom: 17,
    darkLabels: false,
    attribution: "&copy; OpenStreetMap &copy; OpenTopoMap",
  },
];

function getMapSkin(id: string): MapSkinDef {
  return MAP_SKINS.find((s) => s.id === id) || MAP_SKINS[0];
}

function readStoredSkin(): MapSkinId {
  try {
    const raw = window.localStorage.getItem(MAP_SKIN_STORAGE_KEY);
    if (raw && MAP_SKINS.some((s) => s.id === raw)) {
      return raw as MapSkinId;
    }
  } catch {
    // storage unavailable
  }
  return "standard";
}

function writeStoredSkin(id: MapSkinId): void {
  try {
    window.localStorage.setItem(MAP_SKIN_STORAGE_KEY, id);
  } catch {
    // storage unavailable
  }
}

export interface MapSite {
  key: string;
  name: string;
  latitude: number;
  longitude: number;
  offlineCount: number;
}

/** Time each site stays in view before sliding to the next one. */
const TOUR_INTERVAL_MS = 15_000;
/** Duration of the gentle pan transition. */
const PAN_DURATION_S = 0.9;
/** Zoom level when parked on a single site (balances street context & low tile churn on Smart TVs). */
const SITE_ZOOM = 13;

function activeIndex(index: number, length: number): number {
  if (length === 0 || index < 0) return -1;
  return ((index % length) + length) % length;
}

export default function DashboardMap({
  sites,
  emptyText = "No sites with coordinates yet",
  active = true,
}: {
  sites: MapSite[];
  emptyText?: string;
  active?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const tileLayerRef = useRef<TileLayer | null>(null);
  const tileUrlRef = useRef<string>("");
  const layerRef = useRef<LayerGroup | null>(null);
  const leafletRef = useRef<LeafletModule | null>(null);
  const markersRef = useRef<CircleMarker[]>([]);
  const pulseRef = useRef<Marker | null>(null);
  const sitesRef = useRef<MapSite[]>(sites);
  const indexRef = useRef(-1);
  const initializedRef = useRef(false);
  const [ready, setReady] = useState(false);
  const [skin, setSkin] = useState<MapSkinId>("standard");
  const skinRef = useRef<MapSkinId>("standard");
  const [index, setIndex] = useState(-1); // -1 = overview until the tour starts
  const [docVisible, setDocVisible] = useState(true);

  useEffect(() => {
    const initial = readStoredSkin();
    skinRef.current = initial;
    setSkin(initial);
  }, []);

  useEffect(() => {
    const onVis = () => setDocVisible(!document.hidden);
    onVis();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  useEffect(() => {
    sitesRef.current = sites;
  }, [sites]);

  useEffect(() => {
    indexRef.current = index;
  }, [index]);

  // Init the map once (Leaflet needs window — dynamic import keeps SSR safe).
  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | null = null;
    (async () => {
      const L = (await import("leaflet")).default;
      if (disposed || !containerRef.current) return;
      leafletRef.current = L;
      const container = containerRef.current;
      const map = L.map(container, {
        center: [12.8797, 121.774], // Philippines
        zoom: 6,
        preferCanvas: true, // canvas renderer for 100+ circle markers
        zoomControl: false,
        attributionControl: false,
        zoomAnimation: false,
        fadeAnimation: false,
        markerZoomAnimation: false,
      });
      L.control.zoom({ position: "bottomleft" }).addTo(map);
      const initialSkin = getMapSkin(skinRef.current);
      tileUrlRef.current = initialSkin.url;
      tileLayerRef.current = L.tileLayer(initialSkin.url, {
        ...(initialSkin.subdomains ? { subdomains: initialSkin.subdomains } : {}),
        maxZoom: initialSkin.maxZoom,
        keepBuffer: 0,
        updateWhenIdle: true,
        updateWhenZooming: false,
        attribution: initialSkin.attribution,
      }).addTo(map);
      layerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;
      setReady(true);
      // The grid stretches this container after init — without re-measuring,
      // Leaflet keeps the smaller size and the overflow area shows gray.
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => map.invalidateSize());
        observer.observe(container);
      }
    })();
    return () => {
      disposed = true;
      observer?.disconnect();
      pulseRef.current?.remove();
      tileLayerRef.current?.remove();
      mapRef.current?.remove();
      mapRef.current = null;
      tileLayerRef.current = null;
      layerRef.current = null;
      leafletRef.current = null;
      markersRef.current = [];
      pulseRef.current = null;
    };
  }, []);

  // Swap map tile skin cleanly without resetting zoom, tour, or markers.
  useEffect(() => {
    skinRef.current = skin;
    const L = leafletRef.current;
    const map = mapRef.current;
    if (!ready || !L || !map) return;

    const chosen = getMapSkin(skin);
    if (tileUrlRef.current === chosen.url) return;
    tileUrlRef.current = chosen.url;
    tileLayerRef.current?.remove();
    tileLayerRef.current = L.tileLayer(chosen.url, {
      ...(chosen.subdomains ? { subdomains: chosen.subdomains } : {}),
      maxZoom: chosen.maxZoom,
      keepBuffer: 0,
      updateWhenIdle: true,
      updateWhenZooming: false,
      attribution: chosen.attribution,
    }).addTo(map);
  }, [skin, ready]);

  // Hide permanent labels that would overlap a higher-priority one: the
  // active site first, then the rest in index order. Batches reads before
  // writes to avoid N synchronous layout thrashing cycles on Smart TVs.
  const relayoutLabels = useCallback(() => {
    const markers = markersRef.current;
    if (markers.length === 0) return;

    const act = activeIndex(indexRef.current, markers.length);
    const order = markers.map((_, i) => i);
    if (act >= 0) {
      order.splice(act, 1);
      order.unshift(act);
    }

    const els: Array<{ i: number; el: HTMLElement }> = [];
    for (const i of order) {
      const el = markers[i].getTooltip()?.getElement();
      if (!el) continue;
      if (el.style.visibility !== "visible") el.style.visibility = "visible";
      els.push({ i, el });
    }

    const rects = els.map((entry) => ({
      ...entry,
      rect: entry.el.getBoundingClientRect(),
    }));

    const placed: { l: number; t: number; r: number; b: number }[] = [];
    const toHide: HTMLElement[] = [];
    for (const { i, el, rect } of rects) {
      if (rect.width === 0 && rect.height === 0) continue;
      const box = {
        l: rect.left - 2,
        t: rect.top - 2,
        r: rect.right + 2,
        b: rect.bottom + 2,
      };
      const collides = placed.some(
        (p) => box.l < p.r && box.r > p.l && box.t < p.b && box.b > p.t
      );
      if (collides && i !== act) {
        toHide.push(el);
        continue;
      }
      placed.push(box);
    }
    for (const el of toHide) {
      el.style.visibility = "hidden";
    }
  }, []);

  // Highlight the active marker: bigger dot, permanent name label on top,
  // and a compositor-driven CSS radar ring (zero JS animation frames).
  const applyActiveStyle = useCallback(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    if (!L || !map) return;

    const list = sitesRef.current;
    const act = activeIndex(indexRef.current, list.length);

    markersRef.current.forEach((marker, i) => {
      const isActive = i === act;
      marker.setStyle({
        radius: isActive ? 9 : 5,
        weight: isActive ? 3 : 1.5,
        color: isActive ? "#1d4ed8" : "#ffffff",
        fillOpacity: isActive ? 1 : 0.95,
      });
      if (isActive) marker.bringToFront();
    });

    relayoutLabels();

    pulseRef.current?.remove();
    pulseRef.current = null;

    const site = act >= 0 ? list[act] : null;
    if (!site) return;

    const pulseMarker = L.marker([site.latitude, site.longitude], {
      icon: L.divIcon({
        className: "map-pulse-marker",
        html: '<div class="map-pulse-ring"></div>',
        iconSize: [36, 36],
        iconAnchor: [18, 18],
      }),
      interactive: false,
      keyboard: false,
    });
    pulseMarker.addTo(map);
    pulseRef.current = pulseMarker;
  }, [relayoutLabels]);

  // Relative label positions change when the view is zoomed or resized
  // (pure pans move every tooltip together, but re-running is harmless).
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    let rafId = 0;
    const relayout = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        relayoutLabels();
      });
    };
    map.on("zoomend moveend resize", relayout);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      map.off("zoomend moveend resize", relayout);
    };
  }, [ready, relayoutLabels]);

  // (Re)build markers whenever the site list changes (initial load + refreshes).
  useEffect(() => {
    if (!ready || sites.length === 0) return;
    const map = mapRef.current;
    const layer = layerRef.current;
    if (!map || !layer) return;

    let cancelled = false;
    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !mapRef.current || !layerRef.current) return;

      layerRef.current.clearLayers();
      markersRef.current = sites.map((site) => {
        const marker = L.circleMarker([site.latitude, site.longitude], {
          radius: 5,
          color: "#ffffff",
          weight: 1.5,
          fillColor: site.offlineCount > 0 ? "#ef4444" : "#22c55e",
          fillOpacity: 0.95,
        });
        marker.bindTooltip(site.name, {
          permanent: true,
          direction: "top",
          className: "map-site-label",
          offset: [0, -10],
        });
        marker.on("click", () => {
          const i = sitesRef.current.findIndex((s) => s.key === site.key);
          if (i >= 0) setIndex(i);
        });
        marker.addTo(layerRef.current!);
        return marker;
      });
      // Rebuild clears styles — re-apply the active highlight + label + pulse.
      applyActiveStyle();
    })();

    return () => {
      cancelled = true;
    };
  }, [sites, ready, applyActiveStyle]);

  // Tour: advance to the next site every TOUR_INTERVAL_MS while visible.
  useEffect(() => {
    if (!ready || !active || !docVisible || sites.length === 0) return;
    const id = window.setInterval(() => {
      setIndex((i) => (i + 1) % sitesRef.current.length);
    }, TOUR_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [ready, active, docVisible, sites.length]);

  // Re-measure Leaflet when switching back to this tab from display:none.
  useEffect(() => {
    if (!ready || !active || !mapRef.current) return;
    mapRef.current.invalidateSize({ animate: false });
    relayoutLabels();
  }, [ready, active, relayoutLabels]);

  // Move the view: fitBounds overview on first data, flyTo afterwards.
  useEffect(() => {
    if (!ready || !active || !docVisible) return;
    const list = sitesRef.current;
    if (list.length === 0) return;

    if (index < 0) {
      // Overview until the first tick (or before data ever arrives).
      if (!initializedRef.current) {
        initializedRef.current = true;
        const bounds = list.map(
          (s) => [s.latitude, s.longitude] as [number, number]
        );
        if (bounds.length > 1) {
          mapRef.current?.fitBounds(bounds, {
            padding: [40, 40],
            maxZoom: 12,
            animate: false,
          });
        } else {
          mapRef.current?.setView(bounds[0], SITE_ZOOM, { animate: false });
        }
      }
      return;
    }

    const site = list[activeIndex(index, list.length)];
    if (!site || !mapRef.current) return;
    if (mapRef.current.getZoom() !== SITE_ZOOM) {
      mapRef.current.setView([site.latitude, site.longitude], SITE_ZOOM, {
        animate: false,
      });
    } else {
      mapRef.current.panTo([site.latitude, site.longitude], {
        animate: true,
        duration: PAN_DURATION_S,
        easeLinearity: 0.25,
      });
    }
  }, [index, ready, active, docVisible, sites.length]);

  // Re-highlight when the tour moves to another site.
  useEffect(() => {
    applyActiveStyle();
  }, [index, applyActiveStyle]);

  // Stop the pulse marker on unmount.
  useEffect(() => {
    return () => {
      pulseRef.current?.remove();
    };
  }, []);

  const activeIdx = activeIndex(index, sites.length);
  const activeSite = activeIdx >= 0 ? sites[activeIdx] : null;
  const activeSkinDef = getMapSkin(skin);

  return (
    <div
      className={`relative z-0 isolate h-full w-full ${
        skin === "dark" ? "bg-slate-900" : "bg-slate-100"
      } ${activeSkinDef.darkLabels ? "map-skin-dark" : ""} ${
        activeSkinDef.tileClass || ""
      }`}
    >
      <div ref={containerRef} className="absolute inset-0 h-full w-full" />

      <div className="map-hud-surface absolute top-2.5 right-2.5 z-[1000] bg-white/95 border border-slate-200 rounded-md px-2 py-1 flex items-center gap-1.5 text-[11px] shadow-2xs">
        <span className="text-slate-500 font-medium hidden sm:inline">Map</span>
        <select
          aria-label="Map skin"
          value={skin}
          onChange={(e) => {
            const next = e.target.value as MapSkinId;
            setSkin(next);
            writeStoredSkin(next);
          }}
          className="bg-transparent text-slate-800 font-medium text-[11px] focus:outline-none cursor-pointer"
        >
          {MAP_SKINS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </div>

      {sites.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center text-xs font-medium text-slate-500">
          {emptyText}
        </div>
      )}

      {activeSite ? (
        <div className="map-hud-surface absolute top-2.5 left-2.5 z-[1000] bg-white/95 backdrop-blur border border-slate-200 rounded-md px-3 py-1.5 flex items-center gap-2 text-xs">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${activeSite.offlineCount > 0 ? "bg-red-600" : "bg-emerald-600"}`}
          />
          <span className="font-semibold text-slate-900 truncate max-w-[16rem]">
            {activeSite.name}
          </span>
          <span className="text-slate-400 font-mono tabular-nums shrink-0">
            {activeIdx + 1}/{sites.length}
          </span>
        </div>
      ) : (
        sites.length > 0 && (
          <div className="map-hud-surface absolute top-2.5 left-2.5 z-[1000] bg-white/95 backdrop-blur border border-slate-200 rounded-md px-3 py-1.5 text-xs font-medium text-slate-700">
            Overview · {sites.length} sites
          </div>
        )
      )}
    </div>
  );
}
