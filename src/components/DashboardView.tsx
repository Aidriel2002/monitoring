"use client";

import { memo, useEffect, useState, useCallback, useMemo, useRef } from "react";
import type { RefObject } from "react";
import { useRouter } from "next/navigation";
import { authFetch } from "@/lib/auth-fetch";
import { fetchWithTimeout } from "@/lib/fetch-timeout";
import { getSupabase } from "@/lib/supabase";
import DashboardMap, { MapSite } from "@/components/DashboardMap";
import MonitoringAccessManager from "@/components/MonitoringAccessManager";
import Modal from "@/components/Modal";
import {
  DASHBOARD_CHANNEL_PREFIX,
  DASHBOARD_EVENT,
} from "@/lib/realtime";

interface Project {
  groupId: number;
  name: string;
  type: string;
  description: string;
  businessType: string;
  credentialId?: string;
  credentialName?: string;
  devices: Device[];
  onlineCount: number;
  offlineCount: number;
  totalCount: number;
  latitude?: number;
  longitude?: number;
  province?: string;
  /** Server-side outage start — used when device history is unavailable. */
  oldestOffline?: number;
}

interface Device {
  serialNumber: string;
  productClass: string;
  commonType: string;
  onlineStatus: string;
  aliasName: string;
  name: string;
  localIp: string;
  cpeIp: string;
  mac: string;
  groupName: string;
  lastOnline: number;
  staNums: number;
  credentialId?: string;
  credentialName?: string;
  detailsUnavailable?: boolean;
  offlineCount?: number;
  latitude?: number;
  longitude?: number;
  province?: string;
}

interface RateLimitedCredential {
  id: string;
  name: string;
  retryInSeconds: number;
}

const TIME_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: true,
});

const DATE_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "short",
  day: "numeric",
  weekday: "short",
});

const LAST_SEEN_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});

function getGMT8Time(): string {
  return `${TIME_FMT.format(new Date())} GMT+8`;
}

function getGMT8Date(): string {
  return DATE_FMT.format(new Date());
}

/** v2: versioned so a window saved by the old 100-min build is ignored. */
const NEXT_REFRESH_KEY = "dashboard:nextRefreshAt:v2";
const MANUAL_REFRESH_KEY = "dashboard:manualRefreshAt";
/** Fallback countdown (seconds) until the server reports statusIntervalSeconds. */
const DEFAULT_INTERVAL_SECONDS = 10 * 60;
/** Re-check while a credential is cooling down — server answers from cache. */
const FAST_POLL_SECONDS = 60;
/** Manual Sync Data / spam guard: at most one force sync per minute. */
const MANUAL_REFRESH_COOLDOWN_MS = 60_000;
/** Sync-finished alarm: keep beeping for 8 seconds after the cycle ends. */
const BEEP_DURATION_MS = 8_000;
/** Pause between beeps inside the alarm window. */
const BEEP_REPEAT_MS = 2_000;
/**
 * After a failed sync, park the deadline this far out: the visible countdown
 * shows the retry window and `whenDue` re-fires exactly then — instead of the
 * failure leaving no deadline at all (no countdown, no data, no retry for a
 * full status cycle). Escalates 15 → 30 → 60 on consecutive failures so a
 * hard-down API is not hammered at full speed.
 */
const SYNC_RETRY_BACKOFF_SECONDS = [15, 30, 60] as const;
/** Fetch timeout for /api/dashboard (server may take ~20s on a cold build). */
const DASHBOARD_FETCH_TIMEOUT_MS = 45_000;

let audioCtx: AudioContext | null = null;

/** Short "beep beep" via Web Audio — no audio asset needed. */
function playBeep(): void {
  try {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") void audioCtx.resume();
    const start = audioCtx.currentTime + 0.02;
    for (let i = 0; i < 2; i++) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "square";
      osc.frequency.value = 880;
      const t = start + i * 0.25;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t);
      osc.stop(t + 0.2);
    }
  } catch {
    // Autoplay policies may block audio until the first user gesture.
  }
}

function readNextRefreshAt(): number | null {
  try {
    const raw = sessionStorage.getItem(NEXT_REFRESH_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function writeNextRefreshAt(ts: number): void {
  try {
    sessionStorage.setItem(NEXT_REFRESH_KEY, String(ts));
  } catch {
    // ignore private-mode / quota errors
  }
}

function readManualRefreshAt(): number | null {
  try {
    const raw = sessionStorage.getItem(MANUAL_REFRESH_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function writeManualRefreshAt(ts: number): void {
  try {
    sessionStorage.setItem(MANUAL_REFRESH_KEY, String(ts));
  } catch {
    // ignore
  }
}

function secondsUntil(ts: number): number {
  return Math.max(0, Math.ceil((ts - Date.now()) / 1000));
}

function formatDowntime(lastOnline: number): string {
  if (!lastOnline) return "";
  const ms = Date.now() - lastOnline;
  if (ms < 0) return "Just now";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h ago`;
  if (hours > 0) return `${hours}h ${minutes % 60}m ago`;
  if (minutes > 0) return `${minutes}m ago`;
  return `${seconds}s ago`;
}

/** Whole days offline since `lastOnline` (0 = unknown / not offline). */
function offlineDays(lastOnline: number): number {
  if (!lastOnline) return 0;
  const ms = Date.now() - lastOnline;
  if (ms <= 0) return 0;
  return Math.floor(ms / 86_400_000);
}

/** Offline days count; falls back to a sub-day duration when under 1 day. */
function formatOfflineDays(lastOnline: number): string {
  if (!lastOnline) return "";
  const days = offlineDays(lastOnline);
  if (days > 0) return `${days} ${days === 1 ? "day" : "days"} offline`;
  return formatDowntime(lastOnline);
}

/** Compact last-seen moment for list rows (no timezone suffix). */
function formatLastSeenShort(lastOnline: number): string {
  if (!lastOnline) return "";
  return LAST_SEEN_FMT.format(new Date(lastOnline));
}

/** Accent color for an outage: red (long) → orange → amber (recent). */
function outageSeverity(days: number): { border: string; text: string } {
  if (!days) return { border: "border-gray-300", text: "text-gray-500" };
  if (days >= 90) return { border: "border-red-500", text: "text-red-600" };
  if (days >= 30) return { border: "border-orange-400", text: "text-orange-500" };
  return { border: "border-amber-400", text: "text-amber-600" };
}

/** Auto-scroll speed in px/s driven smoothly at monitor refresh rate (~60fps). */
const AUTO_SCROLL_PX_PER_SEC = 26;
/** How long the auto-scroll rests at top/bottom or after manual user scroll. */
const AUTO_SCROLL_PAUSE_MS = 3_000;

/**
 * Isolated clock component so 1s ticks never re-render the dashboard lists/map.
 */
const HeaderClock = memo(function HeaderClock() {
  const [label, setLabel] = useState("");
  useEffect(() => {
    const tick = () => setLabel(`${getGMT8Date()} · ${getGMT8Time()}`);
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <p className="text-[11px] font-mono tabular-nums text-slate-500">
      {label}
    </p>
  );
});

/**
 * Isolated sync countdown badge so 1s countdown ticks never re-render
 * hundreds of device/site rows on low-power Smart TV browsers.
 */
const NextSyncBadge = memo(function NextSyncBadge({
  onCycleFinished,
}: {
  onCycleFinished: () => void;
}) {
  const [secs, setSecs] = useState(DEFAULT_INTERVAL_SECONDS);
  const prevRef = useRef<number | null>(null);

  useEffect(() => {
    const update = () => {
      const next = readNextRefreshAt();
      if (!next) return;
      const remain = secondsUntil(next);
      setSecs((prev) => (prev === remain ? prev : remain));
      if (remain === 0 && prevRef.current !== null && prevRef.current > 0) {
        onCycleFinished();
      }
      prevRef.current = remain;
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [onCycleFinished]);

  return (
    <span className="text-[11px] font-mono tabular-nums text-slate-500 px-2 py-1 bg-slate-50 border border-slate-200 rounded">
      Next sync {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")}
    </span>
  );
});

/**
 * Smooth 60fps auto-scroll (`requestAnimationFrame`) with zero forced synchronous
 * layout reflows inside the frame loop: `maxScroll` is measured in ResizeObserver
 * / wrap-around, and sub-pixel progress accumulates in JS cleanly.
 */
function useAutoScroll(ref: RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;

    let pausedUntil = 0;
    let lastSetTop = Math.round(el.scrollTop);
    let virtualTop = el.scrollTop;
    let maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    let lastFrame = 0;
    let rafId = 0;
    let disposed = false;

    const measure = () => {
      maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }

    const onScroll = () => {
      if (Math.abs(el.scrollTop - lastSetTop) > 4) {
        virtualTop = el.scrollTop;
        lastSetTop = Math.round(el.scrollTop);
        pausedUntil = performance.now() + AUTO_SCROLL_PAUSE_MS;
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });

    const step = (ts: number) => {
      if (disposed) return;
      rafId = window.requestAnimationFrame(step);

      if (document.hidden) {
        lastFrame = ts;
        return;
      }

      if (!lastFrame) {
        lastFrame = ts;
        return;
      }

      const dt = Math.min(ts - lastFrame, 100);
      lastFrame = ts;

      if (ts < pausedUntil || maxScroll <= 1) return;

      virtualTop += (AUTO_SCROLL_PX_PER_SEC * dt) / 1000;
      if (virtualTop >= maxScroll) {
        measure();
        if (virtualTop >= maxScroll) {
          virtualTop = 0;
          lastSetTop = 0;
          el.scrollTop = 0;
          pausedUntil = ts + AUTO_SCROLL_PAUSE_MS;
          return;
        }
      }

      const targetInt = Math.round(virtualTop);
      if (targetInt !== lastSetTop) {
        lastSetTop = targetInt;
        el.scrollTop = targetInt;
      }
    };

    rafId = window.requestAnimationFrame(step);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, [ref, enabled]);
}

function getSiteOldestOffline(site: Project): number {
  // Ignore devices with unknown lastOnline (0) — one unknown must not hide
  // the known downtime of the rest of the site.
  const times = site.devices
    .filter((d) => d.onlineStatus !== "ON" && d.lastOnline > 0)
    .map((d) => d.lastOnline);
  if (times.length > 0) return Math.min(...times);
  // Shared projects whose device history is denied still carry the outage
  // start the server tracked from aggregate counts.
  return site.oldestOffline || 0;
}

/** Count offline sites per label (province / credential), count-descending. */
function groupOfflineSites(
  sites: Project[],
  key: (site: Project) => string
): { label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const site of sites) {
    const k = key(site);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** Muted architectural tag style for a province name. */
function provinceBadgeClass(province?: string): string {
  if (!province) return "border border-slate-200 bg-slate-100 text-slate-600";
  return "border border-slate-200 bg-slate-50 text-slate-700";
}

/** Region X (Northern Mindanao) provinces the map tour may visit. */
const REGION_10_PROVINCES = new Set([
  "bukidnon",
  "camiguin",
  "lanao del norte",
  "misamis occidental",
  "misamis oriental",
]);

/** Loose Region 10 bounding box (south, west, north, east). */
const REGION_10_BBOX: [number, number, number, number] = [7.0, 123.0, 9.6, 126.0];

/** True only for sites inside Region 10; uses coords when province is unknown. */
function isInRegion10(
  province?: string,
  latitude?: number,
  longitude?: number
): boolean {
  if (province) {
    const p = province.split(",")[0].trim().toLowerCase();
    // A present province that is not Region 10 is authoritative (no bbox
    // fallback), so nearby regions like Davao/Surigao can never slip in.
    return (
      REGION_10_PROVINCES.has(p) ||
      p.startsWith("misamis") ||
      p === "northern mindanao" ||
      p === "region x" ||
      p === "region 10"
    );
  }
  if (latitude == null || longitude == null) return false;
  return (
    latitude >= REGION_10_BBOX[0] &&
    longitude >= REGION_10_BBOX[1] &&
    latitude <= REGION_10_BBOX[2] &&
    longitude <= REGION_10_BBOX[3]
  );
}

export default function DashboardView({
  isActive = true,
  cartrackBadgeCount = 0,
  initialAccess = null,
}: {
  isActive?: boolean;
  cartrackBadgeCount?: number;
  initialAccess?: {
    role: "admin" | "monitoring";
    accountName: string | null;
    email: string;
    allowedProjectCount: number | null;
  } | null;
} = {}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [offlineDevices, setOfflineDevices] = useState<Device[]>([]);
  const [realtimeUserId, setRealtimeUserId] = useState<string | null>(null);
  const [offlineSites, setOfflineSites] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [rateLimited, setRateLimited] = useState(false);
  const [limitedCreds, setLimitedCreds] = useState<RateLimitedCredential[]>([]);
  const [syncFailed, setSyncFailed] = useState(false);
  /** Consecutive failed syncs — drives the escalating retry backoff. */
  const [failCount, setFailCount] = useState(0);
  const [authExpired, setAuthExpired] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [manualCooldown, setManualCooldown] = useState(0);
  const [accessMeta, setAccessMeta] = useState<{
    role: "admin" | "monitoring";
    accountName: string | null;
    email: string;
    allowedProjectCount: number | null;
  } | null>(initialAccess);
  const [accessModalOpen, setAccessModalOpen] = useState(false);
  const fetchAllRef = useRef<(mode?: boolean | "auto") => void>(() => {});
  const inFlightRef = useRef(false);
  // Mirror of syncFailed for the countdown-tick effect (no stale closure).
  const syncFailedRef = useRef(false);
  // Mirror of failCount for the retry-backoff calculation (no stale closure).
  const failCountRef = useRef(0);
  const debounceRef = useRef<number | undefined>(undefined);
  const profileRef = useRef<HTMLDivElement>(null);
  const channelRef = useRef<ReturnType<
    ReturnType<typeof getSupabase>["channel"]
  > | null>(null);
  const router = useRouter();

  // Sync-finished alarm state: beep every few seconds until the deadline.
  const beepUntilRef = useRef(0);
  const beepTimerRef = useRef<number | undefined>(undefined);

  const stopBeeping = useCallback(() => {
    if (beepTimerRef.current) {
      window.clearInterval(beepTimerRef.current);
      beepTimerRef.current = undefined;
    }
    beepUntilRef.current = 0;
  }, []);

  const startBeepSession = useCallback(() => {
    beepUntilRef.current = Date.now() + BEEP_DURATION_MS;
    playBeep();
    if (beepTimerRef.current) return;
    beepTimerRef.current = window.setInterval(() => {
      if (Date.now() >= beepUntilRef.current) {
        stopBeeping();
        return;
      }
      playBeep();
    }, BEEP_REPEAT_MS);
  }, [stopBeeping]);

  // Cleanup any beeping on unmount.
  useEffect(() => stopBeeping, [stopBeeping]);

  const fetchAll = useCallback(async (mode: boolean | "auto" = false) => {
    const force = mode === true;
    const autoSync = mode === "auto";
    // Idempotent: drop concurrent/spam force refreshes.
    if (force) {
      if (inFlightRef.current) return;
      const lastManual = readManualRefreshAt();
      if (lastManual && Date.now() - lastManual < MANUAL_REFRESH_COOLDOWN_MS) {
        return;
      }
      writeManualRefreshAt(Date.now());
      setManualCooldown(Math.ceil(MANUAL_REFRESH_COOLDOWN_MS / 1000));
      setRefreshing(true);
      stopBeeping(); // manual sync acknowledges the alarm
    } else if (inFlightRef.current) {
      return;
    } else if (autoSync) {
      setRefreshing(true);
    }
    inFlightRef.current = true;

    // Park the update window on a short retry: keeps the visible countdown
    // ticking and makes whenDue re-fire soon instead of leaving no deadline
    // (which hid the countdown and skipped retries until the next poll).
    // Escalates on consecutive failures so a hard-down API is not hammered.
    const parkRetry = (fail = true) => {
      if (fail) {
        failCountRef.current += 1;
        setFailCount(failCountRef.current);
      }
      setSyncFailed(fail);
      const backoff =
        SYNC_RETRY_BACKOFF_SECONDS[
          Math.min(failCountRef.current - 1, SYNC_RETRY_BACKOFF_SECONDS.length - 1)
        ] ?? SYNC_RETRY_BACKOFF_SECONDS[0];
      const retryAt = Date.now() + backoff * 1000;
      writeNextRefreshAt(retryAt);
    };

    try {
      const url = force
        ? "/api/dashboard?refresh=status"
        : autoSync
          ? "/api/dashboard?sync=auto"
          : "/api/dashboard";
      const dashRes = await fetchWithTimeout(
        authFetch,
        url,
        undefined,
        DASHBOARD_FETCH_TIMEOUT_MS
      );

      if (dashRes.status === 401) {
        // Stay signed in — only log out when the user clicks Logout.
        setAuthExpired(true);
        parkRetry();
        return;
      }

      if (dashRes.status === 429) {
        setRateLimited(true);
        parkRetry();
        return;
      }

      setRateLimited(false);
      setAuthExpired(false);
      // Non-OK responses (500 JSON errors, proxy 502 HTML) must not be
      // silently treated as an empty-but-successful dashboard.
      if (!dashRes.ok) {
        throw new Error(`Dashboard request failed (HTTP ${dashRes.status})`);
      }
      const dashData = await dashRes.json();

      // The server now reports rebuilds and explicit errors on an OK response —
      // surface them instead of treating the (possibly stale) payload as fresh.
      if (dashData.error) {
        console.warn("Dashboard degraded:", dashData.error);
      }
      const rebuilding = dashData.rebuilding === true;
      if (dashData.error && !rebuilding) {
        throw new Error(dashData.error);
      }

      syncFailedRef.current = false;
      failCountRef.current = 0;
      setFailCount(0);
      setSyncFailed(false);

      // A rebuild-in-progress response carries empty arrays when the build
      // has not finished yet. Replacing good data with those empties blanked
      // the whole dashboard ("rebuild did not finish") until the next poll —
      // keep the previous payload and let the polling pick up the fresh one.
      const nextProjects = dashData.projects || [];
      const nextOfflineDevices = dashData.offlineDevices || [];
      const nextOfflineSites = dashData.offlineSites || [];
      if (!(rebuilding && nextProjects.length === 0)) {
        setProjects(nextProjects);
        setOfflineDevices(nextOfflineDevices);
        setOfflineSites(nextOfflineSites);
      }
      const limited = dashData.rateLimitedCredentials || [];
      setLimitedCreds(limited);
      if (dashData.access && typeof dashData.access === "object") {
        setAccessMeta(dashData.access);
      }
      if (typeof dashData.realtimeUserId === "string" && dashData.realtimeUserId) {
        setRealtimeUserId((prev) =>
          prev === dashData.realtimeUserId ? prev : dashData.realtimeUserId
        );
      }

      const interval =
        typeof dashData.statusIntervalSeconds === "number"
          ? dashData.statusIntervalSeconds
          : DEFAULT_INTERVAL_SECONDS;
      // Remaining server-cache window (falls back to the full interval).
      // Counting THIS down instead of a fresh full interval keeps the client
      // deadline aligned with the server's real expiry — the fetch at 0 then
      // actually rebuilds. With a full-interval countdown, drift made the
      // countdown-end sync hit a still-fresh server cache: no rebuild, no new
      // sites/devices fetched (seen on Netlify).
      const updateIn =
        typeof dashData.nextUpdateInSeconds === "number"
          ? dashData.nextUpdateInSeconds
          : interval;
      const now = Date.now();
      let next: number;
      if (typeof dashData.nextUpdateAt === "number" && dashData.nextUpdateAt > now) {
        // Absolute deadline from the server. For a healthy payload this is
        // shared by every device on the account (builtAt + status TTL), so the
        // update time is unified instead of drifting per device; for rebuilding
        // / rate-limited responses it is a near-future poll target.
        next = dashData.nextUpdateAt;
      } else if (limited.length > 0) {
        // A credential is cooling down — the server answers from cache and
        // makes no Ruijie calls, so poll fast and drop the banner as soon as
        // the cooldown lifts instead of waiting out a full status cycle.
        next = now + FAST_POLL_SECONDS * 1000;
      } else if (rebuilding) {
        // The rebuild is still running in the background — poll again when the
        // server says to (30s) so we pick up the fresh payload when it lands.
        next = now + updateIn * 1000;
      } else {
        // Keep the running window across page switches unless forced or expired.
        const prev = readNextRefreshAt();
        if (!force && prev && prev > now) {
          next = prev;
        } else {
          next = now + updateIn * 1000;
        }
      }
      writeNextRefreshAt(next);
    } catch (error) {
      console.error("Error fetching dashboard:", error);
      syncFailedRef.current = true;
      setSyncFailed(true);
      parkRetry();
    } finally {
      inFlightRef.current = false;
      setRefreshing(false);
      setLoading(false);
    }
  }, [stopBeeping]);

  useEffect(() => {
    fetchAllRef.current = fetchAll;
  }, [fetchAll]);

  useEffect(() => {
    fetchAll();
    // Auto status check every 10m (matches server status TTL).
    const poll = setInterval(() => fetchAll("auto"), DEFAULT_INTERVAL_SECONDS * 1000);
    const whenDue = setInterval(() => {
      const next = readNextRefreshAt();
      if (next && next <= Date.now()) fetchAll("auto");
    }, 2000);
    return () => {
      clearInterval(poll);
      clearInterval(whenDue);
    };
  }, [fetchAll]);

  // Supabase realtime — server/webhook pushes rebuilds so we don't poll harder.
  useEffect(() => {
    if (!realtimeUserId) return;
    const supabase = getSupabase();
    const channel = supabase
      .channel(`${DASHBOARD_CHANNEL_PREFIX}${realtimeUserId}`)
      .on("broadcast", { event: DASHBOARD_EVENT }, () => {
        // Debounce bursts (multi-cred rebuild can emit more than once).
        window.clearTimeout(debounceRef.current);
        debounceRef.current = window.setTimeout(() => {
          fetchAllRef.current();
        }, 400);
      })
      .subscribe();

    channelRef.current = channel;

    return () => {
      window.clearTimeout(debounceRef.current);
      const ch = channelRef.current;
      if (ch) {
        supabase.removeChannel(ch);
        channelRef.current = null;
      }
    };
  }, [realtimeUserId]);

  const handleCycleFinished = useCallback(() => {
    if (!syncFailedRef.current) {
      startBeepSession();
    }
  }, [startBeepSession]);

  // Manual-refresh cooldown ticker — only ticks while cooling down.
  useEffect(() => {
    const computeRemain = () => {
      const last = readManualRefreshAt();
      if (!last) return 0;
      const remain = Math.ceil(
        (MANUAL_REFRESH_COOLDOWN_MS - (Date.now() - last)) / 1000
      );
      return remain > 0 ? remain : 0;
    };
    const initial = computeRemain();
    if (initial !== manualCooldown) setManualCooldown(initial);
    if (initial === 0) return;

    const timer = setInterval(() => {
      const remain = computeRemain();
      setManualCooldown(remain);
      if (remain === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [manualCooldown]);

  const offlineSitesScrollRef = useRef<HTMLDivElement>(null);
  const offlineDevicesScrollRef = useRef<HTMLDivElement>(null);
  const byProvinceScrollRef = useRef<HTMLDivElement>(null);
  const byProjectScrollRef = useRef<HTMLDivElement>(null);
  useAutoScroll(offlineSitesScrollRef, isActive);
  useAutoScroll(offlineDevicesScrollRef, isActive);
  useAutoScroll(byProvinceScrollRef, isActive);
  useAutoScroll(byProjectScrollRef, isActive);

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  const refreshDisabled = refreshing || loading || manualCooldown > 0;

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) {
        setProfileOpen(false);
      }
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  // Sort offline devices: offline days count descending, unknown last
  const sortedOfflineDevices = useMemo(() => {
    return [...offlineDevices].sort((a, b) => {
      const aDays = offlineDays(a.lastOnline);
      const bDays = offlineDays(b.lastOnline);
      if (aDays !== bDays) return bDays - aDays;
      if (!a.lastOnline && !b.lastOnline) return 0;
      if (!a.lastOnline) return 1;
      if (!b.lastOnline) return -1;
      return a.lastOnline - b.lastOnline;
    });
  }, [offlineDevices]);

  // Sort offline sites: offline days count descending (longest offline first), unknown last
  const sortedOfflineSites = useMemo(() => {
    return [...offlineSites].sort((a, b) => {
      const aDays = offlineDays(getSiteOldestOffline(a));
      const bDays = offlineDays(getSiteOldestOffline(b));
      if (aDays !== bDays) return bDays - aDays;
      const aOldest = getSiteOldestOffline(a);
      const bOldest = getSiteOldestOffline(b);
      if (!aOldest && !bOldest) return 0;
      if (!aOldest) return 1;
      if (!bOldest) return -1;
      return aOldest - bOldest;
    });
  }, [offlineSites]);

  const totalDevices = projects.reduce((sum, p) => sum + p.totalCount, 0);
  const totalOnline = projects.reduce((sum, p) => sum + p.onlineCount, 0);
  const totalOffline = projects.reduce((sum, p) => sum + p.offlineCount, 0);
  const sitesOnline = projects.length - offlineSites.length;
  // Only sites where EVERY device is offline count as "Offline sites" in the
  // top bar. Partially-offline sites (some devices up) still appear in the
  // list/panel with a "Partially offline" badge but are excluded from this count.
  const fullyOfflineSites = offlineSites.filter(
    (s) => s.onlineCount === 0
  ).length;
  const partiallyOfflineSites = offlineSites.filter(
    (s) => s.onlineCount > 0
  ).length;
  const sitesPct =
    projects.length > 0 ? (sitesOnline / projects.length) * 100 : 0;
  const devicesPct =
    totalDevices > 0 ? (totalOnline / totalDevices) * 100 : 0;

  const offlineByProvince = useMemo(
    () => groupOfflineSites(offlineSites, (site) => site.province || "Unknown"),
    [offlineSites]
  );

  const offlineByProject = useMemo(
    () =>
      groupOfflineSites(
        offlineSites,
        (site) => site.credentialName || "Unknown"
      ),
    [offlineSites]
  );

  // Offline sites in Region 10 with coordinates, for the auto-touring map.
  const mapSites = useMemo<MapSite[]>(
    () =>
      projects
        .filter(
          (p) =>
            p.offlineCount > 0 &&
            p.latitude != null &&
            p.longitude != null &&
            isInRegion10(p.province, p.latitude, p.longitude)
        )
        .map((p) => ({
          key: `${p.credentialId}-${p.groupId}`,
          name: p.name,
          latitude: p.latitude as number,
          longitude: p.longitude as number,
          offlineCount: p.offlineCount,
        })),
    [projects]
  );

  const isViewer = accessMeta?.role === "monitoring";
  const isAdmin = accessMeta?.role === "admin";

  return (
    <div className="min-h-screen w-full bg-[#F4F5F7] text-slate-900 flex flex-col lg:h-screen lg:overflow-hidden">
      {/* Top Command Bar */}
      <header className="shrink-0 bg-white border-b border-slate-200 px-4 lg:px-5 py-2.5 flex flex-wrap justify-between items-center gap-3">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-3">
            <div className="w-2 h-6 rounded-sm bg-slate-900 shrink-0" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[15px] font-semibold tracking-tight text-slate-900">
                  Multifactors Sales Monitoring
                </h1>
              </div>
              <HeaderClock />
            </div>
          </div>

          {isAdmin && (
            <nav
              aria-label="Primary dashboard tabs"
              className="inline-flex rounded-md bg-slate-100 border border-slate-200 p-0.5"
            >
              <button
                type="button"
                onClick={() => router.push("/dashboard")}
                className="px-3 py-1 text-xs font-semibold rounded bg-white text-slate-900 border border-slate-200/80 shadow-2xs"
              >
                Network Monitoring
              </button>
              <button
                type="button"
                onClick={() => router.push("/cartrack")}
                className="px-3 py-1 text-xs font-medium rounded text-slate-600 hover:text-slate-900 inline-flex items-center gap-1.5 transition-colors"
              >
                Cartrack Fleet
                {cartrackBadgeCount > 0 && (
                  <span className="inline-flex items-center justify-center px-1.5 py-0.25 text-[10px] font-mono tabular-nums font-semibold rounded bg-red-600 text-white">
                    {cartrackBadgeCount}
                  </span>
                )}
              </button>
            </nav>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <NextSyncBadge onCycleFinished={handleCycleFinished} />
          <button
            onClick={() => fetchAll(isAdmin ? true : "auto")}
            disabled={refreshDisabled}
            className="h-8 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1.5"
          >
            {refreshing ? (
              <>
                <svg
                  className="animate-spin h-3.5 w-3.5"
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"
                  />
                </svg>
                Syncing...
              </>
            ) : isAdmin && manualCooldown > 0 ? (
              `Sync data (${manualCooldown}s)`
            ) : isAdmin ? (
              "Sync data"
            ) : (
              "Refresh"
            )}
          </button>
          {isAdmin && (
            <button
              type="button"
              onClick={() => setAccessModalOpen(true)}
              className="h-8 px-3 text-xs font-medium text-white bg-slate-900 border border-slate-900 rounded-md hover:bg-slate-800"
            >
              Add Access
            </button>
          )}
          <button
            onClick={() => router.push("/sites")}
            className="h-8 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
          >
            All Sites
          </button>
          <div className="relative" ref={profileRef}>
            <button
              onClick={() => setProfileOpen((o) => !o)}
              aria-label="Account menu"
              className="h-8 px-2.5 rounded-md bg-white text-slate-700 border border-slate-300 flex items-center gap-1.5 hover:bg-slate-50 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-slate-400"
            >
              <svg className="w-3.5 h-3.5 text-slate-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
              </svg>
              <span className="hidden sm:inline">
                {isViewer
                  ? accessMeta?.accountName || "Viewer"
                  : isAdmin
                    ? "Admin"
                    : "Account"}
              </span>
            </button>
            {profileOpen && (
              <div className="absolute right-0 top-full mt-1.5 w-52 bg-white border border-slate-200 rounded-md shadow-lg z-20 p-1 space-y-0.5">
                {accessMeta?.email && (
                  <div className="px-3 py-2 border-b border-slate-100">
                    <p className="text-xs font-semibold text-slate-900 truncate">
                      {isViewer
                        ? accessMeta.accountName || "Monitoring Viewer"
                        : isAdmin
                          ? "Administrator"
                          : "Account"}
                    </p>
                    <p className="text-[11px] font-mono text-slate-500 truncate">
                      {accessMeta.email}
                    </p>
                  </div>
                )}
                {isAdmin && (
                  <button
                    onClick={() => {
                      setProfileOpen(false);
                      router.push("/settings");
                    }}
                    className="w-full text-left px-3 py-1.5 text-xs font-medium text-slate-700 rounded hover:bg-slate-100"
                  >
                    Settings
                  </button>
                )}
                <button
                  onClick={() => {
                    setProfileOpen(false);
                    handleLogout();
                  }}
                  className="w-full text-left px-3 py-1.5 text-xs font-medium text-red-600 rounded hover:bg-red-50"
                >
                  Logout
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <div className="w-full flex-1 min-h-0 flex flex-col px-4 py-3 gap-3">
        {authExpired && (
          <div className="shrink-0 bg-red-50/80 border border-red-200 rounded-md px-4 py-2.5 flex items-center justify-between">
            <p className="text-xs text-red-800 font-medium">
              Your session has expired. You stay signed in until you log out.
            </p>
            <button
              onClick={() => router.push("/login")}
              className="px-3 py-1 text-xs font-medium text-red-700 bg-white border border-red-300 rounded hover:bg-red-50 shrink-0 ml-4"
            >
              Log in again
            </button>
          </div>
        )}

        {rateLimited && (
          <div className="shrink-0 bg-amber-50/80 border border-amber-200 rounded-md px-4 py-2.5 flex items-center justify-between gap-2">
            <p className="text-xs text-amber-900 font-medium">
              Rate limited by Ruijie API — auto-refresh paused. Wait a few minutes then click Sync Data.
            </p>
          </div>
        )}

        {syncFailed && (
          <div className="shrink-0 bg-red-50/80 border border-red-200 rounded-md px-4 py-2.5">
            <p className="text-xs text-red-800 font-medium">
              Sync failed — retrying automatically in{" "}
              {SYNC_RETRY_BACKOFF_SECONDS[
                Math.min(failCount - 1, SYNC_RETRY_BACKOFF_SECONDS.length - 1)
              ] ?? SYNC_RETRY_BACKOFF_SECONDS[0]}
              s. Dashboard shows last known state.
            </p>
          </div>
        )}

        {limitedCreds.length > 0 && (
          <div className="shrink-0 bg-amber-50/80 border border-amber-200 rounded-md px-4 py-2.5">
            <p className="text-xs text-amber-900 font-semibold">
              API quota limit reached — displaying cached site status
            </p>
            <ul className="mt-1 space-y-0.5">
              {limitedCreds.map((c) => (
                <li key={c.id} className="text-xs text-amber-800">
                  <span className="font-semibold">{c.name}</span> hit Ruijie quota
                  {c.retryInSeconds > 0
                    ? ` — retrying in ${c.retryInSeconds}s`
                    : ""}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Network Telemetry Strip */}
        <section
          aria-label="Network uptime summary"
          className="shrink-0 bg-white border border-slate-200 rounded-lg grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 divide-y sm:divide-y-0 sm:divide-x divide-slate-200"
        >
          <div className="px-4 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
                Total Sites
              </p>
              <span className="text-[10.5px] font-mono tabular-nums text-emerald-700 font-medium">
                {sitesPct.toFixed(1)}%
              </span>
            </div>
            <p className="text-xl font-semibold tabular-nums text-slate-900 mt-1">
              {projects.length}
            </p>
            <div className="h-1 bg-slate-100 rounded-full overflow-hidden mt-1.5">
              <div
                className="h-full bg-emerald-600 rounded-full transition-all duration-500"
                style={{ width: `${sitesPct}%` }}
              />
            </div>
          </div>

          <div className="px-4 py-2.5">
            <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
              Offline Sites
            </p>
            <p
              className={`text-xl font-semibold tabular-nums mt-1 ${
                fullyOfflineSites > 0 ? "text-red-600" : "text-slate-900"
              }`}
            >
              {fullyOfflineSites}
            </p>
            <p className="text-[10.5px] font-mono text-slate-400 mt-1">
              {sitesOnline} of {projects.length} online
            </p>
          </div>

          <div className="px-4 py-2.5">
            <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
              Partial Offline
            </p>
            <p
              className={`text-xl font-semibold tabular-nums mt-1 ${
                partiallyOfflineSites > 0 ? "text-amber-600" : "text-slate-900"
              }`}
            >
              {partiallyOfflineSites}
            </p>
            <p className="text-[10.5px] font-mono text-slate-400 mt-1">
              Mixed device status
            </p>
          </div>

          <div className="px-4 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
                Total Devices
              </p>
              <span className="text-[10.5px] font-mono tabular-nums text-emerald-700 font-medium">
                {devicesPct.toFixed(1)}%
              </span>
            </div>
            <p className="text-xl font-semibold tabular-nums text-slate-900 mt-1">
              {totalDevices}
            </p>
            <div className="h-1 bg-slate-100 rounded-full overflow-hidden mt-1.5">
              <div
                className="h-full bg-emerald-600 rounded-full transition-all duration-500"
                style={{ width: `${devicesPct}%` }}
              />
            </div>
          </div>

          <div className="px-4 py-2.5">
            <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
              Devices Online
            </p>
            <div className="flex items-baseline gap-2 mt-1">
              <span className="w-2 h-2 rounded-full bg-emerald-600 shrink-0" />
              <p className="text-xl font-semibold tabular-nums text-slate-900">
                {totalOnline}
              </p>
            </div>
            <p className="text-[10.5px] font-mono text-slate-400 mt-1">
              Active endpoints
            </p>
          </div>

          <div className="px-4 py-2.5">
            <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
              Offline Devices
            </p>
            <p
              className={`text-xl font-semibold tabular-nums mt-1 ${
                totalOffline > 0 ? "text-red-600" : "text-slate-900"
              }`}
            >
              {totalOffline}
            </p>
            <p className="text-[10.5px] font-mono text-slate-400 mt-1">
              Requires attention
            </p>
          </div>
        </section>

        <main className="flex-1 min-h-0 grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)_minmax(0,1fr)] lg:grid-rows-[auto_minmax(0,1fr)]">
          {/* Left column: site map — auto-tours every site, one per 30s */}
          <div className="bg-white rounded-lg border border-slate-200 overflow-hidden h-[300px] lg:h-auto lg:row-span-2 min-h-0">
            <DashboardMap
              sites={mapSites}
              active={isActive}
              emptyText="No offline sites in Region 10"
            />
          </div>

          {/* Offline breakdown: By province + By project */}
          <div className="lg:col-span-2 bg-white rounded-lg border border-slate-200 overflow-hidden grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
            {/* By province */}
            <div className="flex flex-col min-h-0">
              <div className="px-3.5 py-2 bg-slate-50/80 border-b border-slate-200 shrink-0 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-700">
                    By Province
                  </h2>
                  <span className="px-1.5 py-0.25 rounded text-[11px] font-mono tabular-nums font-semibold bg-red-100 text-red-700">
                    {offlineSites.length}
                  </span>
                </div>
                <span className="text-[11px] text-slate-400">Most offline</span>
              </div>
              <div
                ref={byProvinceScrollRef}
                className="h-[72px] overflow-y-auto list-scroll divide-y divide-slate-100"
              >
                {offlineByProvince.length === 0 ? (
                  <div className="p-6 text-center text-xs text-emerald-700">
                    {loading || refreshing ? "Loading..." : "All sites online"}
                  </div>
                ) : (
                  offlineByProvince.map(({ label, count }) => (
                    <div
                      key={label}
                      className="h-9 flex items-center gap-2.5 px-3.5"
                    >
                      <span
                        className={`inline-flex items-center min-w-0 truncate px-2 py-0.5 rounded text-[11px] font-medium ${provinceBadgeClass(label === "Unknown" ? undefined : label)}`}
                      >
                        {label}
                      </span>
                      <div className="flex-1 min-w-0 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-red-500 rounded-full"
                          style={{
                            width: `${Math.max(6, (count / offlineByProvince[0].count) * 100)}%`,
                          }}
                        />
                      </div>
                      <span className="w-6 text-right text-xs font-mono tabular-nums font-semibold text-red-600">
                        {count}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* By project */}
            <div className="flex flex-col min-h-0">
              <div className="px-3.5 py-2 bg-slate-50/80 border-b border-slate-200 shrink-0 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-700">
                    By Project
                  </h2>
                  <span className="px-1.5 py-0.25 rounded text-[11px] font-mono tabular-nums font-semibold bg-red-100 text-red-700">
                    {offlineSites.length}
                  </span>
                </div>
                <span className="text-[11px] text-slate-400">Most offline</span>
              </div>
              <div
                ref={byProjectScrollRef}
                className="h-[72px] overflow-y-auto list-scroll divide-y divide-slate-100"
              >
                {offlineByProject.length === 0 ? (
                  <div className="p-6 text-center text-xs text-emerald-700">
                    {loading || refreshing ? "Loading..." : "All sites online"}
                  </div>
                ) : (
                  offlineByProject.map(({ label, count }) => (
                    <div
                      key={label}
                      className="h-9 flex items-center gap-2.5 px-3.5"
                    >
                      <span className="text-xs font-medium text-slate-800 min-w-0 shrink truncate">
                        {label}
                      </span>
                      <div className="flex-1 min-w-0 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-red-500 rounded-full"
                          style={{
                            width: `${Math.max(6, (count / offlineByProject[0].count) * 100)}%`,
                          }}
                        />
                      </div>
                      <span className="w-6 text-right text-xs font-mono tabular-nums font-semibold text-red-600">
                        {count}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Offline sites */}
          <div className="flex-1 min-h-0 bg-white rounded-lg border border-slate-200 flex flex-col overflow-hidden">
            <div className="px-3.5 py-2 bg-slate-50/80 border-b border-slate-200 shrink-0 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-700">
                  Offline Sites
                </h2>
                <span className="px-1.5 py-0.25 rounded text-[11px] font-mono tabular-nums font-semibold bg-red-100 text-red-700">
                  {sortedOfflineSites.length}
                </span>
              </div>
              <span className="text-[11px] text-slate-400">
                Longest offline
              </span>
            </div>
            <div
              ref={offlineSitesScrollRef}
              className="flex-1 min-h-0 overflow-y-auto list-scroll divide-y divide-slate-100"
            >
              {loading ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  Loading dashboard data...
                </div>
              ) : sortedOfflineSites.length === 0 ? (
                <div className="p-12 text-center text-xs text-emerald-700">
                  {refreshing ? "Syncing..." : "All sites online"}
                </div>
              ) : (
                sortedOfflineSites.map((site) => {
                  const oldest = getSiteOldestOffline(site);
                  const sev = outageSeverity(offlineDays(oldest));
                  return (
                    <div
                      key={`${site.credentialId}-${site.groupId}`}
                      className={`border-l-2 ${sev.border} px-3 py-2 hover:bg-slate-50/80`}
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        <div className="min-w-0 flex-1">
                          <h3 className="truncate text-xs font-semibold text-slate-900">
                            {site.name}
                          </h3>
                          <div className="mt-1 flex items-center gap-1.5 min-w-0 text-[10.5px]">
                            <span className="max-w-[7rem] truncate text-slate-500 font-medium">
                              {site.province || "Unknown"}
                            </span>
                            <span className="text-slate-300">·</span>
                            <span
                              className={`shrink-0 font-medium ${
                                site.onlineCount > 0
                                  ? "text-amber-700"
                                  : "text-red-600"
                              }`}
                            >
                              {site.onlineCount > 0
                                ? "Partial offline"
                                : "All offline"}
                            </span>
                          </div>
                        </div>
                        <div className="shrink-0 text-right min-w-[5.5rem] whitespace-nowrap">
                          {oldest > 0 ? (
                            <>
                              <p className={`text-xs font-mono tabular-nums font-semibold ${sev.text}`}>
                                {formatOfflineDays(oldest)}
                              </p>
                              <p className="text-[10px] font-mono text-slate-400 mt-0.5 leading-tight">
                                {formatLastSeenShort(oldest)}
                              </p>
                            </>
                          ) : (
                            <p className="text-xs font-mono text-slate-400">Unknown</p>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Offline devices */}
          <div className="flex-1 min-h-0 bg-white rounded-lg border border-slate-200 flex flex-col overflow-hidden">
            <div className="px-3.5 py-2 bg-slate-50/80 border-b border-slate-200 shrink-0 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-700">
                  Offline Devices
                </h2>
                <span className="px-1.5 py-0.25 rounded text-[11px] font-mono tabular-nums font-semibold bg-red-100 text-red-700">
                  {totalOffline}
                </span>
              </div>
              <span className="text-[11px] text-slate-400">
                Longest offline
              </span>
            </div>
            <div
              ref={offlineDevicesScrollRef}
              className="flex-1 min-h-0 overflow-y-auto list-scroll divide-y divide-slate-100"
            >
              {loading ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  Loading dashboard data...
                </div>
              ) : (
                <>
                  {sortedOfflineDevices.length === 0 && (
                    <div className="p-12 text-center text-xs text-emerald-700">
                      {refreshing ? "Syncing..." : "All devices are online"}
                    </div>
                  )}
                  {sortedOfflineDevices.map((device) => {
                    const sev = outageSeverity(offlineDays(device.lastOnline));
                    return (
                      <div
                        key={`${device.credentialName}-${device.serialNumber}`}
                        className={`border-l-2 ${sev.border} px-3 py-2 hover:bg-slate-50/80`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <h3 className="min-w-0 flex-1 truncate text-xs font-medium text-slate-900">
                            {device.aliasName ||
                              device.name ||
                              device.productClass}
                          </h3>
                          {device.lastOnline > 0 && (
                            <div className="shrink-0 text-right whitespace-nowrap">
                              <p className={`text-xs font-mono tabular-nums font-semibold ${sev.text}`}>
                                {formatOfflineDays(device.lastOnline)}
                              </p>
                              <p className="text-[10px] font-mono text-slate-400 mt-0.5 leading-tight">
                                {formatLastSeenShort(device.lastOnline)}
                              </p>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          </div>
        </main>
      </div>

      {isAdmin && (
        <Modal
          wide
          open={accessModalOpen}
          title="Monitoring Shared Project Access Console"
          onClose={() => setAccessModalOpen(false)}
        >
          <MonitoringAccessManager compact />
        </Modal>
      )}
    </div>
  );
}
