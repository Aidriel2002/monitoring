"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { authFetch } from "@/lib/auth-fetch";
import {
  ALARM_TOAST_DURATION_MS,
  formatAlarmTime12h,
  getAlarmPreset,
  getGMT8DateParts,
  normalizeAlarmDays,
  type FunnyAlarmPresetId,
  type ScheduledAlarm,
} from "@/lib/alarm-presets";
import {
  playFunnyAlarm,
  preloadFunnyAlarmAudio,
  stopAllFunnyAlarms,
  unlockAlarmAudio,
} from "@/lib/alarm-sound";

export const ALARMS_UPDATED_EVENT = "scheduled-alarms:updated";
export const ALARMS_TEST_EVENT = "scheduled-alarms:test";
export const ALARMS_BROADCAST_CHANNEL = "ruijie-scheduled-alarms";

interface ActiveAlarmToast {
  uid: number;
  label: string;
  time: string;
  soundId: FunnyAlarmPresetId;
  message: string;
  isPreview: boolean;
  startedAt: number;
  expiresAt: number;
  audioBlocked: boolean;
  muted: boolean;
}

const FIRED_STORAGE_KEY = "scheduled-alarms:fired:v1";
const ALARM_CLIENT_CACHE_KEY = "scheduled-alarms:client:v1";
const ALARM_CLIENT_TTL_MS = 10 * 60_000;

function readClientAlarmsCache(): ScheduledAlarm[] | null {
  try {
    const raw = window.sessionStorage.getItem(ALARM_CLIENT_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      alarms?: ScheduledAlarm[];
      fetchedAt?: number;
    };
    if (
      Array.isArray(parsed.alarms) &&
      typeof parsed.fetchedAt === "number" &&
      Date.now() - parsed.fetchedAt < ALARM_CLIENT_TTL_MS
    ) {
      return parsed.alarms;
    }
  } catch {
    // storage unavailable
  }
  return null;
}

function writeClientAlarmsCache(alarms: ScheduledAlarm[]): void {
  try {
    window.sessionStorage.setItem(
      ALARM_CLIENT_CACHE_KEY,
      JSON.stringify({ alarms, fetchedAt: Date.now() })
    );
  } catch {
    // storage unavailable
  }
}

function clearClientAlarmsCache(): void {
  try {
    window.sessionStorage.removeItem(ALARM_CLIENT_CACHE_KEY);
  } catch {
    // storage unavailable
  }
}

function readFiredKeys(): Record<string, number> {
  try {
    const raw = localStorage.getItem(FIRED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function markFiredKey(key: string): void {
  try {
    const now = Date.now();
    const map = readFiredKeys();
    const pruned: Record<string, number> = {};
    // Keep last 48h of keys so localStorage stays compact.
    for (const [k, ts] of Object.entries(map)) {
      if (typeof ts === "number" && now - ts < 48 * 60 * 60 * 1000) {
        pruned[k] = ts;
      }
    }
    pruned[key] = now;
    localStorage.setItem(FIRED_STORAGE_KEY, JSON.stringify(pruned));
  } catch {
    // ignore storage quota / private mode
  }
}

function hasFiredKey(key: string): boolean {
  const map = readFiredKeys();
  return typeof map[key] === "number";
}

export function notifyAlarmsUpdated(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(ALARMS_UPDATED_EVENT));
  try {
    const bc = new BroadcastChannel(ALARMS_BROADCAST_CHANNEL);
    bc.postMessage({ type: "updated" });
    bc.close();
  } catch {
    // BroadcastChannel optional
  }
}

export function triggerAlarmToastPreview(alarm: {
  label: string;
  time: string;
  soundId: FunnyAlarmPresetId;
  message: string;
}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(ALARMS_TEST_EVENT, {
      detail: alarm,
    })
  );
}

export default function ScheduledAlarmRunner() {
  const pathname = usePathname();
  const isLoginPage = pathname === "/login";

  const [alarms, setAlarms] = useState<ScheduledAlarm[]>([]);
  const [activeToasts, setActiveToasts] = useState<ActiveAlarmToast[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const alarmsRef = useRef<ScheduledAlarm[]>([]);
  const toastUidRef = useRef(0);
  const firedMemRef = useRef<Set<string>>(new Set());
  const soundRepeatTimersRef = useRef<Map<number, number>>(new Map());
  const expiryTimersRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    alarmsRef.current = alarms;
  }, [alarms]);

  // Unlock browser Web Audio on first user interaction anywhere in the app.
  useEffect(() => {
    if (isLoginPage) return;
    const onGesture = () => {
      void unlockAlarmAudio();
    };
    document.addEventListener("pointerdown", onGesture, { passive: true });
    document.addEventListener("keydown", onGesture, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onGesture);
      document.removeEventListener("keydown", onGesture);
    };
  }, [isLoginPage]);

  const clearSoundRepeat = useCallback((uid: number) => {
    const repeatTimer = soundRepeatTimersRef.current.get(uid);
    if (repeatTimer) {
      window.clearInterval(repeatTimer);
      soundRepeatTimersRef.current.delete(uid);
    }
  }, []);

  const clearToastTimers = useCallback(
    (uid: number) => {
      clearSoundRepeat(uid);
      const expiryTimer = expiryTimersRef.current.get(uid);
      if (expiryTimer) {
        window.clearTimeout(expiryTimer);
        expiryTimersRef.current.delete(uid);
      }
    },
    [clearSoundRepeat]
  );

  const dismissToast = useCallback(
    (uid: number) => {
      clearToastTimers(uid);
      stopAllFunnyAlarms();
      setActiveToasts((prev) => prev.filter((t) => t.uid !== uid));
    },
    [clearToastTimers]
  );

  const muteToast = useCallback(
    (uid: number) => {
      clearSoundRepeat(uid);
      stopAllFunnyAlarms();
      setActiveToasts((prev) =>
        prev.map((t) => (t.uid === uid ? { ...t, muted: true } : t))
      );
    },
    [clearSoundRepeat]
  );

  const unmuteAndPlay = useCallback(
    async (uid: number, soundId: FunnyAlarmPresetId, expiresAt: number) => {
      const ok = await unlockAlarmAudio();
      if (!ok) return;
      const preset = getAlarmPreset(soundId);
      const remainingMs = Math.max(1_000, expiresAt - Date.now());
      const res = playFunnyAlarm(soundId, {
        loop: Boolean(preset.audioUrl),
        maxDurationMs: remainingMs,
      });
      if (res.played) {
        setActiveToasts((prev) =>
          prev.map((t) =>
            t.uid === uid ? { ...t, audioBlocked: false, muted: false } : t
          )
        );
      }
    },
    []
  );

  const showAlarmToast = useCallback(
    (item: {
      label: string;
      time: string;
      soundId: FunnyAlarmPresetId;
      message: string;
      isPreview?: boolean;
    }) => {
      const uid = ++toastUidRef.current;
      const startedAt = Date.now();
      const expiresAt = startedAt + ALARM_TOAST_DURATION_MS;
      const preset = getAlarmPreset(item.soundId);
      const isSampleClip = Boolean(preset.audioUrl);

      const firstPlay = playFunnyAlarm(item.soundId, {
        loop: isSampleClip,
        maxDurationMs: ALARM_TOAST_DURATION_MS,
      });

      setNowMs(startedAt);
      setActiveToasts((prev) => [
        ...prev,
        {
          uid,
          label: item.label,
          time: item.time,
          soundId: item.soundId,
          message: item.message,
          isPreview: Boolean(item.isPreview),
          startedAt,
          expiresAt,
          audioBlocked: !firstPlay.played,
          muted: false,
        },
      ]);

      // Sample audio clips use native Web Audio looping for 30s; short synths repeat every 3.2s.
      if (!isSampleClip) {
        const repeatId = window.setInterval(() => {
          if (Date.now() + 900 >= expiresAt) {
            clearSoundRepeat(uid);
            return;
          }
          const res = playFunnyAlarm(item.soundId);
          if (res.played) {
            setActiveToasts((prev) =>
              prev.map((t) =>
                t.uid === uid && t.audioBlocked
                  ? { ...t, audioBlocked: false }
                  : t
              )
            );
          }
        }, 3_200);
        soundRepeatTimersRef.current.set(uid, repeatId);
      }

      // Show toast for exactly 30 seconds.
      const expiryId = window.setTimeout(() => {
        dismissToast(uid);
      }, ALARM_TOAST_DURATION_MS);
      expiryTimersRef.current.set(uid, expiryId);
    },
    [clearSoundRepeat, dismissToast]
  );

  const forbiddenRef = useRef(false);

  const fetchAlarms = useCallback(
    async (force = false) => {
      if (isLoginPage || forbiddenRef.current) return;
      if (!force) {
        const cached = readClientAlarmsCache();
        if (cached) {
          setAlarms(cached);
          for (const a of cached) preloadFunnyAlarmAudio(a.soundId);
          return;
        }
      }
      try {
        const res = await authFetch("/api/settings/alarms", {
          cache: "no-store",
        });
        if (res.status === 401 || res.status === 403) {
          forbiddenRef.current = true;
          clearClientAlarmsCache();
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as { alarms?: ScheduledAlarm[] };
        if (Array.isArray(data.alarms)) {
          setAlarms(data.alarms);
          writeClientAlarmsCache(data.alarms);
          for (const a of data.alarms) {
            preloadFunnyAlarmAudio(a.soundId);
          }
        }
      } catch {
        // ignore transient network errors
      }
    },
    [isLoginPage]
  );

  useEffect(() => {
    if (isLoginPage) return;
    void fetchAlarms(false);

    const refreshTimer = window.setInterval(() => {
      void fetchAlarms(true);
    }, 10 * 60_000);
    const onUpdated = () => {
      forbiddenRef.current = false;
      clearClientAlarmsCache();
      void fetchAlarms(true);
    };
    const onTest = (e: Event) => {
      const custom = e as CustomEvent<{
        label: string;
        time: string;
        soundId: FunnyAlarmPresetId;
        message: string;
      }>;
      if (!custom.detail) return;
      showAlarmToast({
        ...custom.detail,
        isPreview: true,
      });
    };

    window.addEventListener(ALARMS_UPDATED_EVENT, onUpdated);
    window.addEventListener(ALARMS_TEST_EVENT, onTest);

    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel(ALARMS_BROADCAST_CHANNEL);
      bc.onmessage = () => {
        forbiddenRef.current = false;
        clearClientAlarmsCache();
        void fetchAlarms(true);
      };
    } catch {
      // optional
    }

    return () => {
      window.clearInterval(refreshTimer);
      window.removeEventListener(ALARMS_UPDATED_EVENT, onUpdated);
      window.removeEventListener(ALARMS_TEST_EVENT, onTest);
      if (bc) bc.close();
    };
  }, [fetchAlarms, isLoginPage, showAlarmToast]);

  // Poll the GMT+8 clock every 500ms and fire matching alarms once per minute.
  useEffect(() => {
    if (isLoginPage) return;

    const checkSchedule = () => {
      const list = alarmsRef.current;
      if (list.length === 0) return;

      const { dateKey, timeHHmm, dayOfWeek } = getGMT8DateParts(new Date());
      for (const alarm of list) {
        if (!alarm.enabled) continue;
        if (alarm.time !== timeHHmm) continue;
        const days = normalizeAlarmDays(alarm.days);
        if (!days.includes(dayOfWeek)) continue;

        const dedupeKey = `${alarm.id}:${dateKey}:${alarm.time}:${alarm.updatedAt}`;
        if (firedMemRef.current.has(dedupeKey) || hasFiredKey(dedupeKey)) {
          continue;
        }

        firedMemRef.current.add(dedupeKey);
        markFiredKey(dedupeKey);

        const preset = getAlarmPreset(alarm.soundId);
        showAlarmToast({
          label: alarm.label,
          time: alarm.time,
          soundId: alarm.soundId,
          message: alarm.message || preset.defaultMessage,
          isPreview: false,
        });
      }
    };

    checkSchedule();
    const ticker = window.setInterval(checkSchedule, 5_000);
    return () => window.clearInterval(ticker);
  }, [isLoginPage, showAlarmToast]);

  // Smooth countdown progress bar + deterministic auto-expiry guard.
  useEffect(() => {
    if (activeToasts.length === 0) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      setActiveToasts((prev) => {
        const expired = prev.filter((t) => now >= t.expiresAt);
        if (expired.length === 0) return prev;
        for (const t of expired) {
          clearToastTimers(t.uid);
        }
        const remaining = prev.filter((t) => now < t.expiresAt);
        if (remaining.length === 0) {
          stopAllFunnyAlarms();
        }
        return remaining;
      });
    }, 100);
    return () => window.clearInterval(id);
  }, [activeToasts.length, clearToastTimers]);

  // Cleanup all timers on unmount.
  useEffect(() => {
    const repeatMap = soundRepeatTimersRef.current;
    const expiryMap = expiryTimersRef.current;
    return () => {
      for (const timer of repeatMap.values()) window.clearInterval(timer);
      for (const timer of expiryMap.values()) window.clearTimeout(timer);
      repeatMap.clear();
      expiryMap.clear();
      stopAllFunnyAlarms();
    };
  }, []);

  const visibleToasts = activeToasts.filter((t) => t.expiresAt > nowMs);
  if (isLoginPage || visibleToasts.length === 0) return null;

  return (
    <div
      aria-live="assertive"
      className="fixed top-4 left-1/2 -translate-x-1/2 z-[70] flex flex-col gap-3 w-full max-w-md px-4 pointer-events-none"
    >
      {visibleToasts.map((t) => {
        const preset = getAlarmPreset(t.soundId);
        const remainingMs = Math.max(0, t.expiresAt - nowMs);
        const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
        const pct = Math.max(
          0,
          Math.min(100, (remainingMs / ALARM_TOAST_DURATION_MS) * 100)
        );

        return (
          <div
            key={t.uid}
            role="alert"
            className="pointer-events-auto relative overflow-hidden rounded-xl border-2 border-amber-400 bg-white shadow-2xl toast-in"
          >
            <div className="p-4 flex items-start gap-3">
              <div className="text-3xl leading-none select-none animate-bounce shrink-0 mt-0.5">
                {preset.emoji}
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 mb-1">
                  <span className="text-xs font-bold uppercase tracking-wide text-amber-700 bg-amber-100 border border-amber-300 rounded px-1.5 py-0.5">
                    {t.isPreview ? "Alarm Preview" : "Scheduled Alarm"}
                  </span>
                  <span
                    className={`text-xs font-medium border rounded px-1.5 py-0.5 ${preset.badgeClass}`}
                  >
                    {preset.name}
                  </span>
                  <span className="text-xs font-mono text-gray-500 ml-auto">
                    {remainingSec}s
                  </span>
                </div>

                <div className="flex items-baseline gap-2">
                  <h4 className="text-sm font-bold text-gray-900 truncate">
                    {t.label}
                  </h4>
                  <span className="text-xs font-mono text-gray-500 shrink-0">
                    {formatAlarmTime12h(t.time)} GMT+8
                  </span>
                </div>

                <p className="mt-1 text-sm text-gray-700 leading-snug">
                  {t.message}
                </p>

                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  {t.audioBlocked ? (
                    <button
                      type="button"
                      onClick={() =>
                        void unmuteAndPlay(t.uid, t.soundId, t.expiresAt)
                      }
                      className="text-xs font-semibold text-amber-800 bg-amber-100 border border-amber-400 hover:bg-amber-200 rounded px-2.5 py-1 animate-pulse"
                    >
                      Tap to play funny sound
                    </button>
                  ) : !t.muted ? (
                    <button
                      type="button"
                      onClick={() => muteToast(t.uid)}
                      className="text-xs font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 rounded px-2 py-1"
                    >
                      Mute sound
                    </button>
                  ) : (
                    <span className="text-xs text-gray-400">Muted</span>
                  )}

                  <button
                    type="button"
                    onClick={() => dismissToast(t.uid)}
                    className="ml-auto text-xs font-medium text-gray-600 hover:text-gray-900 underline"
                  >
                    Dismiss
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={() => dismissToast(t.uid)}
                aria-label="Dismiss alarm"
                className="text-gray-400 hover:text-gray-700 shrink-0 text-sm leading-none p-1"
              >
                &#x2715;
              </button>
            </div>

            {/* 30-second auto-close countdown bar */}
            <div className="h-1.5 w-full bg-amber-100">
              <div
                className="h-full bg-gradient-to-r from-amber-500 via-orange-500 to-rose-500 transition-[width] duration-100 ease-linear"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
