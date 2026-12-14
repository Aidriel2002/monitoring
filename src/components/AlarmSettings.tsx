"use client";

import { useEffect, useRef, useState } from "react";
import { authFetch } from "@/lib/auth-fetch";
import ConfirmModal, { ConfirmDialog } from "@/components/ConfirmModal";
import Modal from "@/components/Modal";
import ToastContainer, { ToastItem } from "@/components/Toast";
import {
  ALL_DAYS,
  DAY_LABELS,
  FUNNY_ALARM_PRESETS,
  QUICK_PRESET_ALARMS,
  formatAlarmDays,
  formatAlarmTime12h,
  getAlarmPreset,
  getGMT8DateParts,
  type FunnyAlarmPresetId,
  type PresetAlarmTemplate,
  type ScheduledAlarm,
} from "@/lib/alarm-presets";
import {
  playFunnyAlarm,
  preloadFunnyAlarmAudio,
  stopAllFunnyAlarms,
  unlockAlarmAudio,
} from "@/lib/alarm-sound";
import {
  notifyAlarmsUpdated,
  triggerAlarmToastPreview,
} from "@/components/ScheduledAlarmRunner";

const INPUT_CLASS =
  "mt-1 block w-full px-3 py-2 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-blue-500 focus:border-blue-500 text-sm";

function isDefaultPresetMessage(msg: string): boolean {
  const trimmed = msg.trim();
  if (!trimmed) return true;
  return FUNNY_ALARM_PRESETS.some((p) => p.defaultMessage === trimmed);
}

function getGMT8ClockLabel(): string {
  return (
    new Date().toLocaleTimeString("en-US", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }) + " GMT+8"
  );
}

export default function AlarmSettings() {
  const [alarms, setAlarms] = useState<ScheduledAlarm[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [gmt8Now, setGmt8Now] = useState("");

  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ScheduledAlarm | null>(null);
  const [formLabel, setFormLabel] = useState("");
  const [formTime, setFormTime] = useState("08:00");
  const [formSoundId, setFormSoundId] = useState<FunnyAlarmPresetId>("rooster");
  const [formMessage, setFormMessage] = useState(
    getAlarmPreset("rooster").defaultMessage
  );
  const [formDays, setFormDays] = useState<number[]>([...ALL_DAYS]);
  const [formEnabled, setFormEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [addingPresetKey, setAddingPresetKey] = useState<string | null>(null);
  const [formError, setFormError] = useState("");

  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialog | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);

  function pushToast(kind: ToastItem["kind"], message: string): number {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, kind, message }]);
    if (kind !== "loading") {
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4000);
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
      }, 4000);
    }
  }

  function dismissToast(id: number) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  async function loadAlarms() {
    try {
      const res = await authFetch("/api/settings/alarms", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) {
        setLoadError(data.error || "Failed to load alarm schedules");
        return;
      }
      setAlarms(Array.isArray(data.alarms) ? data.alarms : []);
      setLoadError("");
    } catch {
      setLoadError("Network error while loading alarms");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAlarms();
    preloadFunnyAlarmAudio("maniudto-na-ta");
  }, []);

  useEffect(() => {
    setGmt8ClockLabel();
    function setGmt8ClockLabel() {
      setGmt8Now(getGMT8ClockLabel());
    }
    const timer = window.setInterval(setGmt8ClockLabel, 1000);
    return () => window.clearInterval(timer);
  }, []);

  function openAdd() {
    const nextMinParts = getGMT8DateParts(new Date(Date.now() + 60_000));
    const defaultPreset = getAlarmPreset("rooster");
    setEditing(null);
    setFormLabel("");
    setFormTime(nextMinParts.timeHHmm);
    setFormSoundId("rooster");
    setFormMessage(defaultPreset.defaultMessage);
    setFormDays([...ALL_DAYS]);
    setFormEnabled(true);
    setFormError("");
    setShowForm(true);
  }

  function openEdit(alarm: ScheduledAlarm) {
    setEditing(alarm);
    setFormLabel(alarm.label);
    setFormTime(alarm.time);
    setFormSoundId(alarm.soundId);
    setFormMessage(alarm.message);
    setFormDays(alarm.days.length > 0 ? [...alarm.days] : [...ALL_DAYS]);
    setFormEnabled(alarm.enabled);
    setFormError("");
    setShowForm(true);
  }

  function closeForm() {
    setShowForm(false);
    setFormError("");
  }

  function selectSoundPreset(soundId: FunnyAlarmPresetId) {
    setFormSoundId(soundId);
    if (isDefaultPresetMessage(formMessage)) {
      setFormMessage(getAlarmPreset(soundId).defaultMessage);
    }
  }

  async function handlePreviewSound(soundId: FunnyAlarmPresetId) {
    stopAllFunnyAlarms();
    await unlockAlarmAudio();
    playFunnyAlarm(soundId);
  }

  async function handlePreviewToast(alarm: {
    label: string;
    time: string;
    soundId: FunnyAlarmPresetId;
    message: string;
  }) {
    stopAllFunnyAlarms();
    await unlockAlarmAudio();
    triggerAlarmToastPreview(alarm);
  }

  function toggleDay(day: number) {
    setFormDays((prev) => {
      if (prev.includes(day)) {
        // Always keep at least one day active.
        if (prev.length === 1) return prev;
        return prev.filter((d) => d !== day);
      }
      return [...prev, day].sort((a, b) => a - b);
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError("");

    const label = formLabel.trim();
    if (!label) {
      setFormError("Please enter an alarm label.");
      return;
    }
    if (!formTime) {
      setFormError("Please choose a trigger time.");
      return;
    }

    setSaving(true);
    const toastId = pushToast(
      "loading",
      editing ? "Saving alarm changes..." : "Creating scheduled alarm..."
    );

    try {
      const payload = {
        ...(editing ? { id: editing.id } : {}),
        label,
        time: formTime,
        days: formDays,
        soundId: formSoundId,
        message: formMessage.trim() || getAlarmPreset(formSoundId).defaultMessage,
        enabled: formEnabled,
      };

      const res = await authFetch("/api/settings/alarms", {
        method: editing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();

      if (!res.ok) {
        setFormError(data.error || "Failed to save alarm");
        updateToast(toastId, "error", data.error || "Failed to save alarm");
        return;
      }

      if (Array.isArray(data.alarms)) {
        setAlarms(data.alarms);
      } else {
        await loadAlarms();
      }
      notifyAlarmsUpdated();
      updateToast(
        toastId,
        "success",
        editing ? `Updated "${label}"` : `Added alarm "${label}"`
      );
      closeForm();
    } catch {
      setFormError("Network error while saving alarm");
      updateToast(toastId, "error", "Network error while saving alarm");
    } finally {
      setSaving(false);
    }
  }

  async function handleAddQuickPreset(tpl: PresetAlarmTemplate) {
    setAddingPresetKey(tpl.key);
    const toastId = pushToast("loading", `Adding "${tpl.label}" preset...`);
    try {
      const res = await authFetch("/api/settings/alarms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: tpl.label,
          time: tpl.time,
          days: tpl.days,
          soundId: tpl.soundId,
          message: tpl.message,
          enabled: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        updateToast(toastId, "error", data.error || "Failed to add preset");
        return;
      }
      if (Array.isArray(data.alarms)) {
        setAlarms(data.alarms);
      } else {
        await loadAlarms();
      }
      notifyAlarmsUpdated();
      updateToast(toastId, "success", `Added preset "${tpl.label}"`);
    } catch {
      updateToast(toastId, "error", "Network error while adding preset");
    } finally {
      setAddingPresetKey(null);
    }
  }

  async function handleToggleEnabled(alarm: ScheduledAlarm) {
    setTogglingId(alarm.id);
    const nextEnabled = !alarm.enabled;
    try {
      const res = await authFetch("/api/settings/alarms", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: alarm.id, enabled: nextEnabled }),
      });
      const data = await res.json();
      if (!res.ok) {
        pushToast("error", data.error || "Failed to toggle alarm");
        return;
      }
      if (Array.isArray(data.alarms)) {
        setAlarms(data.alarms);
      } else {
        setAlarms((prev) =>
          prev.map((a) =>
            a.id === alarm.id ? { ...a, enabled: nextEnabled } : a
          )
        );
      }
      notifyAlarmsUpdated();
      pushToast(
        "success",
        nextEnabled ? `Enabled "${alarm.label}"` : `Paused "${alarm.label}"`
      );
    } catch {
      pushToast("error", "Network error while updating alarm");
    } finally {
      setTogglingId(null);
    }
  }

  function askDelete(alarm: ScheduledAlarm) {
    setConfirmDialog({
      title: "Delete scheduled alarm",
      message: `Remove "${alarm.label}" (${formatAlarmTime12h(alarm.time)} GMT+8)?`,
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () => {
        setConfirmDialog(null);
        void performDelete(alarm);
      },
    });
  }

  async function performDelete(alarm: ScheduledAlarm) {
    const toastId = pushToast("loading", `Deleting "${alarm.label}"...`);
    try {
      const res = await authFetch(
        `/api/settings/alarms?id=${encodeURIComponent(alarm.id)}`,
        { method: "DELETE" }
      );
      const data = await res.json();
      if (!res.ok) {
        updateToast(toastId, "error", data.error || "Failed to delete alarm");
        return;
      }
      if (Array.isArray(data.alarms)) {
        setAlarms(data.alarms);
      } else {
        setAlarms((prev) => prev.filter((a) => a.id !== alarm.id));
      }
      notifyAlarmsUpdated();
      updateToast(toastId, "success", `Deleted "${alarm.label}"`);
    } catch {
      updateToast(toastId, "error", "Network error while deleting alarm");
    }
  }

  return (
    <div className="space-y-6">
      {/* Quick Preset Alarms */}
      <div className="bg-white shadow rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h3 className="text-base font-semibold text-gray-900">
              Quick Preset Alarms
            </h3>
            <p className="text-xs text-gray-500 mt-0.5">
              One-click funny alarm presets, or create custom schedules below.
              All alarms display a toast notification for 30 seconds (GMT+8:{" "}
              <span className="font-mono font-medium text-gray-700">
                {gmt8Now || "--:--:--"}
              </span>
              ).
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {QUICK_PRESET_ALARMS.map((tpl) => {
            const preset = getAlarmPreset(tpl.soundId);
            const busy = addingPresetKey === tpl.key;
            return (
              <div
                key={tpl.key}
                className="border border-gray-200 rounded-lg p-3 flex flex-col justify-between gap-2 bg-gray-50/70"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xl" aria-hidden="true">
                      {preset.emoji}
                    </span>
                    <span className="text-xs font-mono font-semibold text-gray-700 bg-white border border-gray-200 rounded px-1.5 py-0.5">
                      {formatAlarmTime12h(tpl.time)}
                    </span>
                  </div>
                  <p className="mt-1.5 text-sm font-semibold text-gray-900">
                    {tpl.label}
                  </p>
                  <p className="text-xs text-gray-500">
                    {preset.name} &middot; {formatAlarmDays(tpl.days)}
                  </p>
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleAddQuickPreset(tpl)}
                    disabled={busy}
                    className="flex-1 px-2.5 py-1.5 text-xs font-medium text-emerald-700 bg-white border border-emerald-500 rounded hover:bg-emerald-50 disabled:opacity-50"
                  >
                    {busy ? "Adding..." : "+ Add Preset"}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handlePreviewToast({
                        label: tpl.label,
                        time: tpl.time,
                        soundId: tpl.soundId,
                        message: tpl.message,
                      })
                    }
                    className="px-2.5 py-1.5 text-xs font-medium text-amber-700 bg-white border border-amber-400 rounded hover:bg-amber-50"
                    title="Preview 30s toast notification & funny alarm sound"
                  >
                    Test
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Configured Alarms List */}
      <div className="bg-white shadow rounded-lg">
        <div className="p-6 border-b border-gray-200 flex flex-wrap justify-between items-center gap-3">
          <div>
            <h2 className="text-xl font-semibold text-gray-900">
              Scheduled Alarms ({alarms.length})
            </h2>
            <p className="text-xs text-gray-500 mt-1">
              Set multiple daily or weekday alarms with selectable funny sounds.
              Toasts auto-dismiss after 30 seconds across all pages.
            </p>
          </div>
          <button
            type="button"
            onClick={openAdd}
            className="px-4 py-2 text-sm font-medium text-emerald-600 bg-transparent border border-emerald-600 rounded-md hover:bg-emerald-50"
          >
            Add Alarm
          </button>
        </div>

        {loadError && (
          <div className="p-4 m-4 bg-red-50 border border-red-200 rounded-md text-sm text-red-700">
            {loadError}
          </div>
        )}

        <div className="divide-y divide-gray-200">
          {loading ? (
            <div className="p-6 text-center text-gray-500">Loading alarms...</div>
          ) : alarms.length === 0 ? (
            <div className="p-8 text-center text-gray-500">
              No scheduled alarms yet. Click <strong>Add Alarm</strong> or pick
              a <strong>Quick Preset Alarm</strong> above!
            </div>
          ) : (
            alarms.map((alarm) => {
              const preset = getAlarmPreset(alarm.soundId);
              const toggling = togglingId === alarm.id;
              return (
                <div
                  key={alarm.id}
                  className={`p-4 flex flex-wrap items-center justify-between gap-4 ${
                    alarm.enabled ? "" : "bg-gray-50 opacity-75"
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <span className="text-2xl mt-0.5 select-none" aria-hidden="true">
                      {preset.emoji}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-base font-bold font-mono text-gray-900">
                          {formatAlarmTime12h(alarm.time)}
                        </span>
                        <span className="text-xs font-mono text-gray-400">
                          ({alarm.time} GMT+8)
                        </span>
                        <span className="font-medium text-gray-900">
                          {alarm.label}
                        </span>
                        <span
                          className={`text-xs font-medium border rounded px-1.5 py-0.5 ${preset.badgeClass}`}
                        >
                          {preset.name}
                        </span>
                        {!alarm.enabled && (
                          <span className="text-xs font-medium text-gray-600 bg-gray-200 rounded px-1.5 py-0.5">
                            Paused
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-gray-500 mt-1">
                        Schedule: {formatAlarmDays(alarm.days)}
                      </p>
                      <p className="text-sm text-gray-700 mt-1">
                        {alarm.message}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void handlePreviewToast({
                          label: alarm.label,
                          time: alarm.time,
                          soundId: alarm.soundId,
                          message: alarm.message,
                        })
                      }
                      className="px-3 py-1 text-xs font-medium text-amber-700 bg-transparent border border-amber-500 rounded hover:bg-amber-50"
                      title="Show the 30-second toast notification and play this funny alarm now"
                    >
                      Test 30s Toast
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleToggleEnabled(alarm)}
                      disabled={toggling}
                      className={`px-3 py-1 text-xs font-medium text-white rounded disabled:opacity-50 ${
                        alarm.enabled
                          ? "bg-emerald-600 hover:bg-emerald-700"
                          : "bg-gray-500 hover:bg-gray-600"
                      }`}
                    >
                      {toggling
                        ? "Saving..."
                        : alarm.enabled
                          ? "Enabled"
                          : "Paused"}
                    </button>
                    <button
                      type="button"
                      onClick={() => openEdit(alarm)}
                      className="px-3 py-1 text-xs font-medium text-blue-600 bg-transparent border border-blue-600 rounded hover:bg-blue-50"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => askDelete(alarm)}
                      className="px-3 py-1 text-xs font-medium text-red-600 bg-transparent border border-red-600 rounded hover:bg-red-50"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Add / Edit Alarm Modal */}
      <Modal
        open={showForm}
        title={editing ? `Edit Alarm — ${editing.label}` : "Add Scheduled Alarm"}
        onClose={closeForm}
        wide
      >
        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-2 rounded text-sm">
              {formError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700">
                Alarm Label
              </label>
              <input
                type="text"
                required
                maxLength={80}
                value={formLabel}
                onChange={(e) => setFormLabel(e.target.value)}
                placeholder="e.g., Afternoon Router Check"
                className={INPUT_CLASS}
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700">
                Alarm Time (GMT+8)
              </label>
              <input
                type="time"
                required
                value={formTime}
                onChange={(e) => setFormTime(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Select Funny Preset Alarm Sound
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {FUNNY_ALARM_PRESETS.map((preset) => {
                const selected = formSoundId === preset.id;
                return (
                  <div
                    key={preset.id}
                    onClick={() => selectSoundPreset(preset.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectSoundPreset(preset.id);
                      }
                    }}
                    className={`flex items-center justify-between gap-2 p-2.5 rounded-lg border cursor-pointer transition-colors ${
                      selected
                        ? "border-amber-500 bg-amber-50"
                        : "border-gray-200 hover:bg-gray-50"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="text-xl shrink-0" aria-hidden="true">
                        {preset.emoji}
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-gray-900 truncate">
                          {preset.name}
                        </p>
                        <p className="text-xs text-gray-500 truncate">
                          {preset.tagline}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        selectSoundPreset(preset.id);
                        void handlePreviewSound(preset.id);
                      }}
                      className="px-2.5 py-1 text-xs font-medium text-amber-800 bg-white border border-amber-400 rounded hover:bg-amber-100 shrink-0"
                    >
                      Play
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between">
              <label className="block text-sm font-medium text-gray-700">
                Toast Message (displayed for 30 seconds)
              </label>
              <button
                type="button"
                onClick={() =>
                  setFormMessage(getAlarmPreset(formSoundId).defaultMessage)
                }
                className="text-xs text-blue-600 hover:underline"
              >
                Use preset message
              </button>
            </div>
            <textarea
              rows={2}
              maxLength={240}
              value={formMessage}
              onChange={(e) => setFormMessage(e.target.value)}
              placeholder={getAlarmPreset(formSoundId).defaultMessage}
              className={INPUT_CLASS}
            />
          </div>

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <label className="block text-sm font-medium text-gray-700">
                Repeat Days
              </label>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => setFormDays([...ALL_DAYS])}
                  className="text-xs px-2 py-0.5 rounded border border-gray-300 text-gray-600 hover:bg-gray-100"
                >
                  Every day
                </button>
                <button
                  type="button"
                  onClick={() => setFormDays([1, 2, 3, 4, 5])}
                  className="text-xs px-2 py-0.5 rounded border border-gray-300 text-gray-600 hover:bg-gray-100"
                >
                  Weekdays
                </button>
                <button
                  type="button"
                  onClick={() => setFormDays([0, 6])}
                  className="text-xs px-2 py-0.5 rounded border border-gray-300 text-gray-600 hover:bg-gray-100"
                >
                  Weekends
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {DAY_LABELS.map((dayName, idx) => {
                const active = formDays.includes(idx);
                return (
                  <button
                    key={dayName}
                    type="button"
                    onClick={() => toggleDay(idx)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md border ${
                      active
                        ? "bg-blue-600 text-white border-blue-600"
                        : "bg-white text-gray-700 border-gray-300 hover:bg-gray-50"
                    }`}
                  >
                    {dayName}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
            <input
              type="checkbox"
              checked={formEnabled}
              onChange={(e) => setFormEnabled(e.target.checked)}
              className="h-4 w-4 text-blue-600 rounded border-gray-300"
            />
            Alarm enabled (triggers automatically at scheduled GMT+8 time)
          </label>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-gray-200">
            <button
              type="button"
              onClick={() =>
                void handlePreviewToast({
                  label: formLabel.trim() || "Preview Alarm",
                  time: formTime || "08:00",
                  soundId: formSoundId,
                  message:
                    formMessage.trim() ||
                    getAlarmPreset(formSoundId).defaultMessage,
                })
              }
              className="px-4 py-2 text-sm font-medium text-amber-700 bg-transparent border border-amber-500 rounded-md hover:bg-amber-50"
            >
              Test 30s Toast &amp; Sound
            </button>

            <div className="flex gap-3">
              <button
                type="button"
                onClick={closeForm}
                className="px-4 py-2 text-sm font-medium text-gray-600 bg-transparent border border-gray-400 rounded-md hover:bg-gray-100"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50"
              >
                {saving ? "Saving..." : editing ? "Save Changes" : "Save Alarm"}
              </button>
            </div>
          </div>
        </form>
      </Modal>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      <ConfirmModal
        dialog={confirmDialog}
        onCancel={() => setConfirmDialog(null)}
      />
    </div>
  );
}
