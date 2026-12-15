import { randomUUID } from "node:crypto";
import { cacheClear, cacheGet, cacheSet } from "@/lib/cache";
import { diskGet, diskSet } from "@/lib/disk-cache";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  getAlarmPreset,
  isValidAlarmTime,
  isValidPresetId,
  normalizeAlarmDays,
  type FunnyAlarmPresetId,
  type ScheduledAlarm,
} from "@/lib/alarm-presets";

const ALARMS_TABLE = "scheduled_alarms";
const FALLBACK_TABLE = "geo_cache";
const ALARMS_CACHE_TTL_MS = 5 * 60_000;
const ALARMS_MISSING_TABLE_KEY = "scheduled-alarms:missing-table";

function alarmsMemKey(userId: string): string {
  return `scheduled-alarms:v1:${userId}`;
}

function cacheAlarms(userId: string, alarms: ScheduledAlarm[]): void {
  cacheSet(alarmsMemKey(userId), alarms, ALARMS_CACHE_TTL_MS);
  diskSet(alarmsMemKey(userId), alarms);
}

function invalidateAlarmsCache(userId: string): void {
  cacheClear(alarmsMemKey(userId));
}

function fallbackKey(userId: string): string {
  return `scheduled-alarms:v1:${userId}`;
}

function isMissingTableError(
  error: { code?: string; message?: string } | null
): boolean {
  if (!error) return false;
  if (error.code === "PGRST205" || error.code === "42P01") return true;
  const msg = (error.message || "").toLowerCase();
  return msg.includes("could not find the table") || msg.includes("does not exist");
}

interface AlarmRow {
  id: string;
  user_id: string;
  label: string;
  alarm_time: string;
  days: unknown;
  sound_id: string;
  message: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

function sortAlarms(alarms: ScheduledAlarm[]): ScheduledAlarm[] {
  return [...alarms].sort(
    (a, b) => a.time.localeCompare(b.time) || a.createdAt.localeCompare(b.createdAt)
  );
}

function rowToAlarm(row: AlarmRow): ScheduledAlarm {
  const soundId: FunnyAlarmPresetId = isValidPresetId(row.sound_id)
    ? row.sound_id
    : "rooster";
  const preset = getAlarmPreset(soundId);
  return {
    id: row.id,
    label: row.label,
    time: isValidAlarmTime(row.alarm_time) ? row.alarm_time : "08:00",
    days: normalizeAlarmDays(row.days),
    soundId,
    message: (row.message || "").trim() || preset.defaultMessage,
    enabled: row.enabled !== false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeFallbackList(raw: unknown): ScheduledAlarm[] {
  if (!Array.isArray(raw)) return [];
  const list: ScheduledAlarm[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<ScheduledAlarm>;
    if (typeof obj.id !== "string" || !obj.id) continue;
    if (!isValidAlarmTime(obj.time)) continue;
    const soundId: FunnyAlarmPresetId = isValidPresetId(obj.soundId)
      ? obj.soundId
      : "rooster";
    const preset = getAlarmPreset(soundId);
    list.push({
      id: obj.id,
      label: (obj.label || "Scheduled Alarm").trim() || "Scheduled Alarm",
      time: obj.time,
      days: normalizeAlarmDays(obj.days),
      soundId,
      message: (obj.message || "").trim() || preset.defaultMessage,
      enabled: obj.enabled !== false,
      createdAt: obj.createdAt || new Date().toISOString(),
      updatedAt: obj.updatedAt || new Date().toISOString(),
    });
  }
  return sortAlarms(list);
}

async function loadFromFallback(userId: string): Promise<ScheduledAlarm[]> {
  const sb = getSupabaseServiceRole();
  const { data } = await sb
    .from(FALLBACK_TABLE)
    .select("value")
    .eq("key", fallbackKey(userId))
    .maybeSingle();
  return normalizeFallbackList(data?.value);
}

async function saveToFallback(
  userId: string,
  alarms: ScheduledAlarm[]
): Promise<void> {
  const sb = getSupabaseServiceRole();
  const sorted = sortAlarms(alarms);
  const { error } = await sb.from(FALLBACK_TABLE).upsert(
    {
      key: fallbackKey(userId),
      value: sorted,
      stored_at: new Date().toISOString(),
    },
    { onConflict: "key" }
  );
  if (error) {
    throw new Error(`Failed to persist alarms: ${error.message}`);
  }
  cacheAlarms(userId, sorted);
}

export async function listScheduledAlarms(
  userId: string,
  options?: { force?: boolean }
): Promise<ScheduledAlarm[]> {
  if (!options?.force) {
    const mem = cacheGet<ScheduledAlarm[]>(alarmsMemKey(userId));
    if (mem) return mem;

    const disk = diskGet<ScheduledAlarm[]>(alarmsMemKey(userId));
    if (Array.isArray(disk)) {
      cacheSet(alarmsMemKey(userId), disk, ALARMS_CACHE_TTL_MS);
      return disk;
    }
  }

  const sb = getSupabaseServiceRole();
  const tableMissing =
    !options?.force && cacheGet<boolean>(ALARMS_MISSING_TABLE_KEY) === true;

  if (!tableMissing) {
    const { data, error } = await sb
      .from(ALARMS_TABLE)
      .select("*")
      .eq("user_id", userId)
      .order("alarm_time", { ascending: true });

    if (!error) {
      const sorted = sortAlarms(((data || []) as AlarmRow[]).map(rowToAlarm));
      cacheAlarms(userId, sorted);
      return sorted;
    }

    if (!isMissingTableError(error)) {
      throw new Error(error.message);
    }
    cacheSet(ALARMS_MISSING_TABLE_KEY, true, 15 * 60_000);
  }

  const fb = await loadFromFallback(userId);
  cacheAlarms(userId, fb);
  return fb;
}

export interface CreateAlarmInput {
  label: string;
  time: string;
  days: number[];
  soundId: FunnyAlarmPresetId;
  message: string;
  enabled: boolean;
}

export async function createScheduledAlarm(
  userId: string,
  input: CreateAlarmInput
): Promise<{ alarm: ScheduledAlarm; alarms: ScheduledAlarm[] }> {
  const sb = getSupabaseServiceRole();
  const nowIso = new Date().toISOString();

  const { data, error } = await sb
    .from(ALARMS_TABLE)
    .insert({
      user_id: userId,
      label: input.label,
      alarm_time: input.time,
      days: normalizeAlarmDays(input.days),
      sound_id: input.soundId,
      message: input.message,
      enabled: input.enabled,
    })
    .select("*")
    .single();

  if (!error && data) {
    invalidateAlarmsCache(userId);
    const alarm = rowToAlarm(data as AlarmRow);
    const alarms = await listScheduledAlarms(userId, { force: true });
    return { alarm, alarms };
  }

  if (!isMissingTableError(error)) {
    throw new Error(error?.message || "Failed to create alarm");
  }
  cacheSet(ALARMS_MISSING_TABLE_KEY, true, 15 * 60_000);

  const existing = await loadFromFallback(userId);
  const alarm: ScheduledAlarm = {
    id: randomUUID(),
    label: input.label,
    time: input.time,
    days: normalizeAlarmDays(input.days),
    soundId: input.soundId,
    message: input.message,
    enabled: input.enabled,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const next = sortAlarms([...existing, alarm]);
  await saveToFallback(userId, next);
  return { alarm, alarms: next };
}

export interface UpdateAlarmInput {
  id: string;
  label?: string;
  time?: string;
  days?: number[];
  soundId?: FunnyAlarmPresetId;
  message?: string;
  enabled?: boolean;
}

export async function updateScheduledAlarm(
  userId: string,
  input: UpdateAlarmInput
): Promise<{ alarm: ScheduledAlarm; alarms: ScheduledAlarm[] } | null> {
  const sb = getSupabaseServiceRole();
  const nowIso = new Date().toISOString();

  const patch: Record<string, unknown> = { updated_at: nowIso };
  if (input.label !== undefined) patch.label = input.label;
  if (input.time !== undefined) patch.alarm_time = input.time;
  if (input.days !== undefined) patch.days = normalizeAlarmDays(input.days);
  if (input.soundId !== undefined) patch.sound_id = input.soundId;
  if (input.message !== undefined) patch.message = input.message;
  if (input.enabled !== undefined) patch.enabled = input.enabled;

  const { data, error } = await sb
    .from(ALARMS_TABLE)
    .update(patch)
    .eq("id", input.id)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();

  if (!error) {
    if (!data) return null;
    invalidateAlarmsCache(userId);
    const alarm = rowToAlarm(data as AlarmRow);
    const alarms = await listScheduledAlarms(userId, { force: true });
    return { alarm, alarms };
  }

  if (!isMissingTableError(error)) {
    throw new Error(error.message);
  }
  cacheSet(ALARMS_MISSING_TABLE_KEY, true, 15 * 60_000);

  const existing = await loadFromFallback(userId);
  const idx = existing.findIndex((a) => a.id === input.id);
  if (idx === -1) return null;

  const prev = existing[idx];
  const updated: ScheduledAlarm = {
    ...prev,
    label: input.label !== undefined ? input.label : prev.label,
    time: input.time !== undefined ? input.time : prev.time,
    days: input.days !== undefined ? normalizeAlarmDays(input.days) : prev.days,
    soundId: input.soundId !== undefined ? input.soundId : prev.soundId,
    message: input.message !== undefined ? input.message : prev.message,
    enabled: input.enabled !== undefined ? input.enabled : prev.enabled,
    updatedAt: nowIso,
  };
  const next = sortAlarms(existing.map((a, i) => (i === idx ? updated : a)));
  await saveToFallback(userId, next);
  return { alarm: updated, alarms: next };
}

export async function deleteScheduledAlarm(
  userId: string,
  id: string
): Promise<ScheduledAlarm[]> {
  const sb = getSupabaseServiceRole();
  const { error } = await sb
    .from(ALARMS_TABLE)
    .delete()
    .eq("id", id)
    .eq("user_id", userId);

  if (!error) {
    invalidateAlarmsCache(userId);
    return listScheduledAlarms(userId, { force: true });
  }

  if (!isMissingTableError(error)) {
    throw new Error(error.message);
  }
  cacheSet(ALARMS_MISSING_TABLE_KEY, true, 15 * 60_000);

  const existing = await loadFromFallback(userId);
  const next = existing.filter((a) => a.id !== id);
  await saveToFallback(userId, next);
  return next;
}
