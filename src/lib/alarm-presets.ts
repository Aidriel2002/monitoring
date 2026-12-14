export type FunnyAlarmPresetId =
  | "rooster"
  | "clown-horn"
  | "boing"
  | "rubber-duck"
  | "sad-trombone"
  | "ufo"
  | "chicken-panic"
  | "maniudto-na-ta";

export interface FunnyAlarmPreset {
  id: FunnyAlarmPresetId;
  name: string;
  emoji: string;
  tagline: string;
  defaultMessage: string;
  badgeClass: string;
  /** Optional audio file path in public/ (loops smoothly across 30s alarms). */
  audioUrl?: string;
}

export interface PresetAlarmTemplate {
  key: string;
  label: string;
  time: string;
  days: number[];
  soundId: FunnyAlarmPresetId;
  message: string;
}

export interface ScheduledAlarm {
  id: string;
  label: string;
  /** 24-hour "HH:mm" in GMT+8 (Asia/Shanghai). */
  time: string;
  /** Day-of-week numbers (0 = Sun ... 6 = Sat). Empty = every day. */
  days: number[];
  soundId: FunnyAlarmPresetId;
  message: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export const ALARM_TOAST_DURATION_MS = 30_000;
export const ALARM_TIMEZONE = "Asia/Shanghai";

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6] as const;
export const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export const FUNNY_ALARM_PRESETS: readonly FunnyAlarmPreset[] = [
  {
    id: "rooster",
    name: "Cock-a-Doodle-Doo!",
    emoji: "🐓",
    tagline: "Dramatic barnyard wake-up crow",
    defaultMessage:
      "Rise & shine! Time to pretend you were already checking the routers!",
    badgeClass: "bg-amber-100 text-amber-800 border-amber-300",
  },
  {
    id: "clown-horn",
    name: "Honk-Honk Circus",
    emoji: "🤡",
    tagline: "Classic triple circus clown honk",
    defaultMessage:
      "HONK HONK! Your scheduled reminder just arrived in oversized shoes.",
    badgeClass: "bg-rose-100 text-rose-800 border-rose-300",
  },
  {
    id: "boing",
    name: "Cartoon Spring Boing",
    emoji: "🌀",
    tagline: "Bouncy cartoon boing-boing wobble",
    defaultMessage:
      "BOING! Bouncing into your screen because it is check-in o'clock!",
    badgeClass: "bg-indigo-100 text-indigo-800 border-indigo-300",
  },
  {
    id: "rubber-duck",
    name: "Squeaky Rubber Duck",
    emoji: "🦆",
    tagline: "Double bath-duck chirp & squeak",
    defaultMessage:
      "Squeak squeak! The office rubber duck demands an immediate status glance.",
    badgeClass: "bg-yellow-100 text-yellow-800 border-yellow-300",
  },
  {
    id: "sad-trombone",
    name: "Wah-Wah-Waaah",
    emoji: "🎺",
    tagline: "Iconic descending cartoon trombone",
    defaultMessage:
      "Wah-wah-waaaah... Break's over! Time to actually check that scheduled task.",
    badgeClass: "bg-purple-100 text-purple-800 border-purple-300",
  },
  {
    id: "ufo",
    name: "Alien Abduction Beam",
    emoji: "🛸",
    tagline: "Sci-fi wobbly flying saucer siren",
    defaultMessage:
      "Beep-boop! Aliens paused their abduction just to trigger your alarm.",
    badgeClass: "bg-emerald-100 text-emerald-800 border-emerald-300",
  },
  {
    id: "chicken-panic",
    name: "Panic Cluck-Bawk!",
    emoji: "🐔",
    tagline: "Chaotic staccato coop alarm",
    defaultMessage:
      "BAWK BAWK BAWK! Nothing is on fire, it is just your scheduled alarm!",
    badgeClass: "bg-orange-100 text-orange-800 border-orange-300",
  },
  {
    id: "maniudto-na-ta",
    name: "Guys, Maniudto Na Ta!",
    emoji: "🍽️",
    tagline: "Trimmed 3s–8s clip looped for 30 seconds",
    defaultMessage:
      "Guys, ah maniudto na ta! Time for your scheduled break / check-in!",
    badgeClass: "bg-pink-100 text-pink-800 border-pink-300",
    audioUrl: "/alarms/maniudto-na-ta.mp3",
  },
];

export const QUICK_PRESET_ALARMS: readonly PresetAlarmTemplate[] = [
  {
    key: "morning-roll-call",
    label: "Morning Roll Call",
    time: "08:00",
    days: [1, 2, 3, 4, 5],
    soundId: "rooster",
    message:
      "Cock-a-doodle-doo! Time for the 8:00 AM network & offline site roll call!",
  },
  {
    key: "lunch-patrol",
    label: "Guys, Maniudto Na Ta!",
    time: "12:00",
    days: [1, 2, 3, 4, 5],
    soundId: "maniudto-na-ta",
    message:
      "Guys, ah maniudto na ta! Step away from the screen for lunch!",
  },
  {
    key: "afternoon-check",
    label: "Afternoon Site Audit",
    time: "15:00",
    days: [1, 2, 3, 4, 5],
    soundId: "clown-horn",
    message:
      "HONK HONK! 3:00 PM check-in — inspect stubborn offline sites before late afternoon!",
  },
  {
    key: "shift-wrap",
    label: "End-of-Shift Wrap Up",
    time: "17:00",
    days: [1, 2, 3, 4, 5],
    soundId: "sad-trombone",
    message:
      "Wah-wah-waaaah... 5:00 PM wrap-up! Final dashboard sweep before logging off.",
  },
];

const PRESET_MAP = new Map<string, FunnyAlarmPreset>(
  FUNNY_ALARM_PRESETS.map((p) => [p.id, p])
);

export function isValidPresetId(id: unknown): id is FunnyAlarmPresetId {
  return typeof id === "string" && PRESET_MAP.has(id);
}

export function getAlarmPreset(id: unknown): FunnyAlarmPreset {
  if (typeof id === "string") {
    const found = PRESET_MAP.get(id);
    if (found) return found;
  }
  return FUNNY_ALARM_PRESETS[0];
}

export function isValidAlarmTime(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function normalizeAlarmDays(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [...ALL_DAYS];
  const unique = new Set<number>();
  for (const item of raw) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 0 && n <= 6) {
      unique.add(n);
    }
  }
  if (unique.size === 0) return [...ALL_DAYS];
  return [...unique].sort((a, b) => a - b);
}

export function formatAlarmTime12h(timeHHmm: string): string {
  if (!isValidAlarmTime(timeHHmm)) return timeHHmm;
  const [hStr, mStr] = timeHHmm.split(":");
  const h24 = Number(hStr);
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${mStr} ${period}`;
}

export function formatAlarmDays(days: number[]): string {
  const norm = normalizeAlarmDays(days);
  if (norm.length === 7) return "Every day";
  if (norm.length === 5 && norm.every((d, i) => d === i + 1)) return "Weekdays";
  if (norm.length === 2 && norm[0] === 0 && norm[1] === 6) return "Weekends";
  return norm.map((d) => DAY_LABELS[d]).join(", ");
}

export interface GMT8DateParts {
  dateKey: string;
  timeHHmm: string;
  dayOfWeek: number;
  second: number;
}

const WEEKDAY_TO_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const gmt8Formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: ALARM_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function getGMT8DateParts(date: Date = new Date()): GMT8DateParts {
  const parts = gmt8Formatter.formatToParts(date);
  let year = "1970";
  let month = "01";
  let day = "01";
  let weekday = "Thu";
  let hour = "00";
  let minute = "00";
  let second = 0;

  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "weekday") weekday = part.value;
    else if (part.type === "hour") hour = part.value === "24" ? "00" : part.value;
    else if (part.type === "minute") minute = part.value;
    else if (part.type === "second") second = Number(part.value) || 0;
  }

  return {
    dateKey: `${year}-${month}-${day}`,
    timeHHmm: `${hour}:${minute}`,
    dayOfWeek: WEEKDAY_TO_INDEX[weekday] ?? 0,
    second,
  };
}
