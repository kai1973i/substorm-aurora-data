/**
 * Shared fail-closed guard for the single locked evaluation window.
 *
 * The interval is half-open:
 *   [2026-11-01T00:00:00Z, 2027-11-01T00:00:00Z)
 *
 * This means every minute of 2027-10-31 UTC remains inside the window.
 */
export const HOLDOUT_START = "2026-11-01T00:00:00Z";
export const HOLDOUT_END_EXCLUSIVE = "2027-11-01T00:00:00Z";
export const HOLDOUT_START_MS = Date.parse(HOLDOUT_START);
export const HOLDOUT_END_MS = Date.parse(HOLDOUT_END_EXCLUSIVE);

export function finiteTimeMs(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function intervalOverlapsHoldout(startMs: number, endExclusiveMs: number): boolean {
  if (!Number.isFinite(startMs) || !Number.isFinite(endExclusiveMs) || endExclusiveMs <= startMs) {
    return true;
  }
  return startMs < HOLDOUT_END_MS && endExclusiveMs > HOLDOUT_START_MS;
}

/**
 * Annual local files are not safe if any part of the year overlaps the holdout:
 * the file may contain mixed locked and unlocked rows before a caller can filter it.
 * Invalid years fail closed.
 */
export function yearlyFileOverlapsHoldout(year: number): boolean {
  if (!Number.isInteger(year) || year < 1 || year > 9998) return true;
  const yearStart = Date.parse(`${String(year).padStart(4, "0")}-01-01T00:00:00Z`);
  const nextYearStart = Date.parse(`${String(year + 1).padStart(4, "0")}-01-01T00:00:00Z`);
  return intervalOverlapsHoldout(yearStart, nextYearStart);
}

/** Split a requested interval into segments that cannot touch the holdout. */
export function segmentsOutsideHoldout(
  startMs: number,
  endExclusiveMs: number,
): Array<[number, number]> {
  if (!Number.isFinite(startMs) || !Number.isFinite(endExclusiveMs) || endExclusiveMs <= startMs) {
    return [];
  }
  if (!intervalOverlapsHoldout(startMs, endExclusiveMs)) {
    return [[startMs, endExclusiveMs]];
  }
  const segments: Array<[number, number]> = [];
  if (startMs < HOLDOUT_START_MS) {
    const end = Math.min(endExclusiveMs, HOLDOUT_START_MS);
    if (end > startMs) segments.push([startMs, end]);
  }
  if (endExclusiveMs > HOLDOUT_END_MS) {
    const start = Math.max(startMs, HOLDOUT_END_MS);
    if (endExclusiveMs > start) segments.push([start, endExclusiveMs]);
  }
  return segments;
}
