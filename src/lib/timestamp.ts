/**
 * Normalize a device/alarm timestamp from Ruijie or TP-Link Omada into epoch ms.
 * Handles 10-digit Unix seconds, 13-digit Unix ms, and numeric strings; rejects
 * invalid/zero or wildly future timestamps (> 24h ahead of server clock).
 */
export function normalizeEpochMs(raw: unknown): number {
  let num = 0;
  if (typeof raw === "number") {
    num = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum)) {
      num = asNum;
    } else {
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) num = parsed;
    }
  }
  if (!Number.isFinite(num) || num <= 0) return 0;
  // Convert 10-digit Unix seconds to milliseconds.
  if (num < 1e11) num *= 1000;
  // Guard against clock/firmware garbage far in the future.
  if (num > Date.now() + 24 * 60 * 60 * 1000) return 0;
  return Math.trunc(num);
}
