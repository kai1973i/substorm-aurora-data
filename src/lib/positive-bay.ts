/**
 * Positive bay index (mid-latitude positive bays near local midnight).
 *
 * Independent, delayed confirmation of substorm onsets. It uses only ground
 * magnetometers at INTERMAGNET observatories and feeds neither the
 * probabilistic model nor WINDMI nor the onset models.
 *
 * Method (see VALIDATION.md, "Positivbucht-Index"):
 * - Seven observatories at middle latitudes: NGK, DOU, FRD, BOU, KAK, CNB, HON.
 *   HON (Honolulu) closes the Pacific gap; it was added after the offline check
 *   before the locked test window.
 * - For each station and minute t: deltaX(t) = X(t) - median(X over
 *   [t-120 min, t-60 min]). At least 30 valid values are required; the
 *   60-minute lag keeps the positive bay itself out of the baseline.
 * - Night sector: local time 20-04 (UTC + longitude * 4 minutes, modulo 1440).
 *   The wider sector was chosen after the offline check before the test window.
 * - Index(t) = maximum deltaX(t) over all stations in the night sector with a
 *   valid value. A station outside the night sector does not contribute.
 * - A positive bay event starts at a new crossing above 15 nT with a 30-minute
 *   refractory period, when at least two night-sector stations are at or above
 *   15 nT. The crossing is a delayed confirmation (about 10-20 minutes after an
 *   AL onset on average), not a forecast.
 * - Live match (PWA "Daten & Modelle"): for each event, check whether the app had an
 *   onset forecast or a ground-substorm hint in the fixed window [event - 30 min,
 *   event] (UTC, inclusive). Only past or same-time hints count. Results are final
 *   once both sources are available and the event is 30 minutes old.
 *
 * Data: INTERMAGNET best-avail 1-min X (geographic north, xyzf) through the
 * BGS GIN HAPI service (https://imag-data.bgs.ac.uk/GIN_V1/hapi, CORS *).
 * Data are provisional; attribution to INTERMAGNET and the observatories is
 * required; non-commercial use (CC BY-NC 4.0 terms).
 */

export interface PositiveBayStation {
  code: string;
  name: string;
  /** Geographic latitude in degrees (south negative). */
  latitude: number;
  /** Geographic longitude in degrees (west negative). */
  longitude: number;
}

export const POSITIVE_BAY_STATIONS: PositiveBayStation[] = [
  { code: "NGK", name: "Niemegk, Deutschland", latitude: 52.07, longitude: 12.68 },
  { code: "DOU", name: "Dourbes, Belgien", latitude: 50.1, longitude: 4.6 },
  { code: "FRD", name: "Fredericksburg, USA", latitude: 38.2, longitude: -77.37 },
  { code: "BOU", name: "Boulder, USA", latitude: 40.14, longitude: -105.24 },
  { code: "KAK", name: "Kakioka, Japan", latitude: 36.23, longitude: 140.19 },
  { code: "CNB", name: "Canberra, Australien", latitude: -35.32, longitude: 149.37 },
  { code: "HON", name: "Honolulu, USA", latitude: 21.32, longitude: -158.0 },
];

export const POSITIVE_BAY_BASELINE_FROM_MIN = 120;
export const POSITIVE_BAY_BASELINE_TO_MIN = 60;
export const POSITIVE_BAY_MIN_BASELINE_VALUES = 30;
export const POSITIVE_BAY_WINDOW_MINUTES = 360;
/** Displayed chart history (24 h). */
export const POSITIVE_BAY_CHART_MINUTES = 1440;
/** Grid window for a 24 h chart: baseline lookback plus displayed history. */
export const POSITIVE_BAY_LONG_WINDOW_MINUTES = POSITIVE_BAY_BASELINE_FROM_MIN + POSITIVE_BAY_CHART_MINUTES;
export const POSITIVE_BAY_DISPLAY_MINUTES = 180;
export const POSITIVE_BAY_THRESHOLD_NT = 15;
export const POSITIVE_BAY_REFRACTORY_MINUTES = 30;
/** Minimum number of night-sector stations at or above the threshold for an event. */
export const POSITIVE_BAY_EVENT_MIN_STATIONS = 2;
/** An event counts as active for this many minutes after its crossing. */
export const POSITIVE_BAY_ACTIVE_MINUTES = 30;
export const POSITIVE_BAY_NIGHT_START_HOUR = 20;
export const POSITIVE_BAY_NIGHT_END_HOUR = 4;
export const POSITIVE_BAY_MAX_ABS_DELTA_NT = 1000;
/** Fixed hit window: a hint counts if its time is in [event - 30 min, event]. */
export const POSITIVE_BAY_HINT_LOOKBACK_MINUTES = 30;
/** A check is final after this many minutes (archive latency, ground confirmation). */
export const POSITIVE_BAY_HINT_FINALIZE_MINUTES = 30;

/** Offline check with real GIN data, only before the locked test window. */
export const POSITIVE_BAY_VALIDATION = {
  mayOct2026: {
    period: "2026-05-01 bis 2026-10-31",
    alOnsets: 599,
    alOnsetsPerDay: 3.26,
    pbiValidShare: 0.9768,
    thresholdNt: 15,
    minStations: 2,
    nightSector: "20–04",
    stations: 7,
    confirmedShare: 0.4908,
    controlMinuteShare: 0.0517,
    minutePpv: 0.3052,
    eventsPerDay: 1.48,
    eventMatchShare: 0.4505,
    unmatchedEventsPerDay: 0.82,
    medianPeakNt: 17.0,
    medianLagMinutes: 18,
  },
  mayOct2025: {
    period: "2025-05-01 bis 2025-10-31",
    alOnsets: 1040,
    alOnsetsPerDay: 5.65,
    pbiValidShare: 0.9748,
    thresholdNt: 15,
    minStations: 2,
    nightSector: "20–04",
    stations: 7,
    confirmedShare: 0.5087,
    controlMinuteShare: 0.0833,
    minutePpv: 0.3411,
    eventsPerDay: 2.42,
    eventMatchShare: 0.4843,
    unmatchedEventsPerDay: 1.25,
    medianPeakNt: 17.8,
    medianLagMinutes: 18,
  },
} as const;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const HAPI = "https://imag-data.bgs.ac.uk/GIN_V1/hapi";

export interface PositiveBayStationSeries {
  code: string;
  /** UTC timestamps in ms. */
  times: number[];
  /** X component (geographic north) in nT. */
  x: number[];
}

export interface PositiveBayAnalysis {
  startMs: number;
  endMs: number;
  /** Minute grid, oldest first. */
  times: number[];
  /** Maximum deltaX in the night sector in nT, or null. */
  index: (number | null)[];
  /** Station with the largest deltaX at each minute. */
  peakStation: (string | null)[];
  /** Number of night-sector stations with a valid deltaX at each minute. */
  stationCount: number[];
  /** Number of night-sector stations with deltaX at or above the threshold at each minute. */
  strongStationCount: number[];
  /** deltaX per station code. */
  delta: Record<string, (number | null)[]>;
  /** Positive bay event times in ms (new crossing, 30-min refractory). */
  events: number[];
  /** Peak, strong-station count and night-sector count for each event. */
  eventDetails: PositiveBayEventDetail[];
  /** Stations with at least one valid deltaX in the analysis window. */
  usedStations: string[];
  /** Index of the last minute with a valid index, or -1. */
  lastValidIndex: number;
}

export interface PositiveBayEventDetail {
  time: number;
  /** Index value at the event (maximum deltaX in the night sector). */
  peakNt: number;
  /** Night-sector stations at or above the threshold at the event. */
  strongStations: number;
  /** Night-sector stations with a valid value at the event. */
  nightStations: number;
}

export interface PositiveBayState {
  /** Latest index value in the window, or null. */
  indexNow: number | null;
  indexTime: number | null;
  peakStation: string | null;
  /** Age of the latest value in minutes relative to nowMs. */
  ageMinutes: number | null;
  /** Night-sector stations with a valid value at the latest minute. */
  stationCountNow: number;
  /** Night-sector stations at or above the threshold at the latest minute. */
  strongStationCountNow: number;
  /** Events in the display window (last 3 hours). */
  recentEvents: number[];
  /** Last event at any time in the analysis window. */
  lastEvent: number | null;
  /** Minutes between the last event and the latest value. */
  eventAgeMinutes: number | null;
  /** Latest index is at or above the threshold. */
  elevated: boolean;
  /** Elevated now or an event within POSITIVE_BAY_ACTIVE_MINUTES. */
  active: boolean;
}

/** Local mean solar time in minutes since local midnight (0..1440). */
export function localMinutesOfDay(longitude: number, timeMs: number): number {
  const utcMinute = Math.floor(timeMs / MINUTE_MS);
  const shifted = utcMinute + longitude * 4;
  return ((shifted % 1440) + 1440) % 1440;
}

/** True if local time at the station longitude is in the night sector. */
export function isNightSector(longitude: number, timeMs: number): boolean {
  const hour = localMinutesOfDay(longitude, timeMs) / 60;
  return hour >= POSITIVE_BAY_NIGHT_START_HOUR || hour < POSITIVE_BAY_NIGHT_END_HOUR;
}

/** Stations currently in the night sector (local time). */
export function nightSectorStations(timeMs: number): PositiveBayStation[] {
  return POSITIVE_BAY_STATIONS.filter((s) => isNightSector(s.longitude, timeMs));
}

/**
 * Start of the next night sector for a station. Returns the current minute if
 * the station is already in the night sector.
 */
export function nextNightSectorStartMs(longitude: number, timeMs: number): number {
  const minuteStart = Math.floor(timeMs / MINUTE_MS) * MINUTE_MS;
  if (isNightSector(longitude, timeMs)) return minuteStart;
  const local = localMinutesOfDay(longitude, minuteStart);
  const startMin = POSITIVE_BAY_NIGHT_START_HOUR * 60;
  const endMin = POSITIVE_BAY_NIGHT_END_HOUR * 60;
  let delta: number;
  if (startMin > endMin) {
    // Night wraps over midnight; outside the night sector means endMin <= local < startMin.
    delta = local < startMin ? startMin - local : 1440 - local + startMin;
  } else {
    delta = local < startMin ? startMin - local : 1440 - local + startMin;
  }
  return minuteStart + delta * MINUTE_MS;
}

function medianSorted(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function insertSorted(sorted: number[], value: number): void {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  sorted.splice(lo, 0, value);
}

function removeSorted(sorted: number[], value: number): void {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  if (lo < sorted.length && sorted[lo] === value) sorted.splice(lo, 1);
}

/**
 * Positive bay events: start of a crossing at or above the threshold, with a
 * refractory period. A value that stays above the threshold does not start a
 * new event.
 */
export function detectPositiveBayEvents(
  times: number[],
  values: (number | null)[],
  threshold = POSITIVE_BAY_THRESHOLD_NT,
  refractoryMinutes = POSITIVE_BAY_REFRACTORY_MINUTES,
  strongCounts?: number[],
  minStations = POSITIVE_BAY_EVENT_MIN_STATIONS,
): number[] {
  const events: number[] = [];
  let lastEvent: number | null = null;
  const n = Math.min(times.length, values.length);
  const qualifies = (i: number) => {
    const v = values[i];
    if (v === null || !Number.isFinite(v) || v < threshold) return false;
    if (!strongCounts) return true;
    const c = strongCounts[i];
    return Number.isFinite(c) && c >= minStations;
  };
  for (let i = 0; i < n; i++) {
    if (!qualifies(i)) continue;
    const prevAbove = i > 0 && qualifies(i - 1);
    if (prevAbove) continue;
    const t = times[i];
    if (lastEvent !== null && t - lastEvent < refractoryMinutes * MINUTE_MS) continue;
    events.push(t);
    lastEvent = t;
  }
  return events;
}

/**
 * Analyse the positive bay index on a 1-min grid ending at endMs.
 * minutes is the number of grid minutes (default 6 hours: 2 hours for the
 * baseline lookback plus 3 hours of displayed history plus margin).
 */
export function analyzePositiveBay(
  series: PositiveBayStationSeries[],
  endMs: number,
  minutes = POSITIVE_BAY_WINDOW_MINUTES,
): PositiveBayAnalysis {
  const gridEnd = Math.floor(endMs / MINUTE_MS) * MINUTE_MS;
  const startMs = gridEnd - (minutes - 1) * MINUTE_MS;
  const times: number[] = new Array(minutes);
  for (let i = 0; i < minutes; i++) times[i] = startMs + i * MINUTE_MS;

  const delta: Record<string, (number | null)[]> = {};
  const usedStations: string[] = [];
  const known = new Set(POSITIVE_BAY_STATIONS.map((s) => s.code));

  for (const s of series) {
    if (!known.has(s.code)) continue;
    const raw: (number | null)[] = new Array(minutes).fill(null);
    for (let i = 0; i < s.times.length; i++) {
      const t = s.times[i];
      const x = s.x[i];
      if (!Number.isFinite(t) || !Number.isFinite(x)) continue;
      if (Math.abs(x) >= 90_000) continue;
      const idx = Math.round((t - startMs) / MINUTE_MS);
      if (idx < 0 || idx >= minutes) continue;
      raw[idx] = x;
    }
    const d: (number | null)[] = new Array(minutes).fill(null);
    const sorted: number[] = [];
    let any = false;
    for (let i = 0; i < minutes; i++) {
      const addIdx = i - POSITIVE_BAY_BASELINE_TO_MIN;
      const removeIdx = i - POSITIVE_BAY_BASELINE_FROM_MIN - 1;
      if (addIdx >= 0) {
        const v = raw[addIdx];
        if (v !== null) insertSorted(sorted, v);
      }
      if (removeIdx >= 0) {
        const v = raw[removeIdx];
        if (v !== null) removeSorted(sorted, v);
      }
      const cur = raw[i];
      if (cur === null) continue;
      if (sorted.length < POSITIVE_BAY_MIN_BASELINE_VALUES) continue;
      const v = cur - medianSorted(sorted);
      if (!Number.isFinite(v)) continue;
      if (Math.abs(v) > POSITIVE_BAY_MAX_ABS_DELTA_NT) continue;
      d[i] = v;
      any = true;
    }
    delta[s.code] = d;
    if (any) usedStations.push(s.code);
  }

  const index: (number | null)[] = new Array(minutes).fill(null);
  const peakStation: (string | null)[] = new Array(minutes).fill(null);
  const stationCount: number[] = new Array(minutes).fill(0);
  const strongStationCount: number[] = new Array(minutes).fill(0);

  for (let i = 0; i < minutes; i++) {
    let max: number | null = null;
    let peak: string | null = null;
    let count = 0;
    let strong = 0;
    for (const meta of POSITIVE_BAY_STATIONS) {
      if (!isNightSector(meta.longitude, times[i])) continue;
      const d = delta[meta.code];
      if (!d) continue;
      const v = d[i];
      if (v === null) continue;
      count++;
      if (v >= POSITIVE_BAY_THRESHOLD_NT) strong++;
      if (max === null || v > max) {
        max = v;
        peak = meta.code;
      }
    }
    if (max !== null) {
      index[i] = max;
      peakStation[i] = peak;
      stationCount[i] = count;
      strongStationCount[i] = strong;
    }
  }

  let lastValidIndex = -1;
  for (let i = minutes - 1; i >= 0; i--) {
    if (index[i] !== null) {
      lastValidIndex = i;
      break;
    }
  }

  const events = detectPositiveBayEvents(
    times,
    index,
    POSITIVE_BAY_THRESHOLD_NT,
    POSITIVE_BAY_REFRACTORY_MINUTES,
    strongStationCount,
    POSITIVE_BAY_EVENT_MIN_STATIONS,
  );
  const eventDetails: PositiveBayEventDetail[] = events.map((time) => {
    const idx = Math.round((time - startMs) / MINUTE_MS);
    return {
      time,
      peakNt: index[idx] ?? POSITIVE_BAY_THRESHOLD_NT,
      strongStations: strongStationCount[idx] ?? 0,
      nightStations: stationCount[idx] ?? 0,
    };
  });

  return {
    startMs,
    endMs: gridEnd,
    times,
    index,
    peakStation,
    stationCount,
    strongStationCount,
    delta,
    events,
    eventDetails,
    usedStations,
    lastValidIndex,
  };
}

export function positiveBayState(analysis: PositiveBayAnalysis, nowMs: number): PositiveBayState {
  const i = analysis.lastValidIndex;
  const indexNow = i >= 0 ? analysis.index[i] : null;
  const indexTime = i >= 0 ? analysis.times[i] : null;
  const recentFrom = nowMs - POSITIVE_BAY_DISPLAY_MINUTES * MINUTE_MS;
  const recentEvents = analysis.events.filter((t) => t >= recentFrom && t <= nowMs);
  const lastEvent = analysis.events.length ? analysis.events[analysis.events.length - 1] : null;
  const eventAgeMinutes =
    indexTime !== null && lastEvent !== null ? (indexTime - lastEvent) / MINUTE_MS : null;
  const elevated = indexNow !== null && indexNow >= POSITIVE_BAY_THRESHOLD_NT;
  const active =
    elevated ||
    (eventAgeMinutes !== null &&
      eventAgeMinutes >= 0 &&
      eventAgeMinutes <= POSITIVE_BAY_ACTIVE_MINUTES);
  return {
    indexNow,
    indexTime,
    peakStation: i >= 0 ? analysis.peakStation[i] : null,
    ageMinutes: indexTime !== null ? (nowMs - indexTime) / MINUTE_MS : null,
    stationCountNow: i >= 0 ? analysis.stationCount[i] : 0,
    strongStationCountNow: i >= 0 ? analysis.strongStationCount[i] : 0,
    recentEvents,
    lastEvent,
    eventAgeMinutes,
    elevated,
    active,
  };
}

export type PositiveBayHintKind = "onset" | "ground";

export interface PositiveBayHint {
  /** Hint time in ms (forecast issue time or ground onset time). */
  time: number;
  kind: PositiveBayHintKind;
  /** Optional short description for the display. */
  detail?: string;
}

export type PositiveBayCheckStatus = "matched" | "unmatched" | "pending";

export interface PositiveBayEventCheck {
  eventTime: number;
  status: PositiveBayCheckStatus;
  matched: boolean;
  /** Hints inside the fixed hit window, oldest first. */
  hints: PositiveBayHint[];
}

export interface PositiveBayCheckOptions {
  nowMs: number;
  /** The onset forecast archive was available. */
  onsetChecked: boolean;
  /** The ground ring covered the UTC day window. */
  groundChecked: boolean;
  /** Latest minute covered by a ground ring analysis, or null. */
  groundCoverEndMs: number | null;
  lookbackMinutes?: number;
  finalizeDelayMinutes?: number;
}

/** Hints in [eventTime - lookback, eventTime], inclusive; oldest first. */
export function positiveBayHintsInWindow(
  eventTime: number,
  hints: PositiveBayHint[],
  lookbackMinutes = POSITIVE_BAY_HINT_LOOKBACK_MINUTES,
): PositiveBayHint[] {
  const from = eventTime - lookbackMinutes * MINUTE_MS;
  return hints
    .filter((hint) => Number.isFinite(hint.time) && hint.time >= from && hint.time <= eventTime)
    .sort((a, b) => a.time - b.time);
}

/**
 * Check events against hints. An event is "matched" as soon as a hint is inside
 * the hit window. It is "unmatched" only when both sources are available, the
 * ground ring covers event + delay and the event is at least delay minutes old.
 * Otherwise the result is "pending".
 */
export function checkPositiveBayEvents(
  events: number[],
  hints: PositiveBayHint[],
  options: PositiveBayCheckOptions,
): PositiveBayEventCheck[] {
  const lookback = options.lookbackMinutes ?? POSITIVE_BAY_HINT_LOOKBACK_MINUTES;
  const delayMs = (options.finalizeDelayMinutes ?? POSITIVE_BAY_HINT_FINALIZE_MINUTES) * MINUTE_MS;
  const unique = [...new Set(events)].filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
  return unique.map((eventTime) => {
    const inside = positiveBayHintsInWindow(eventTime, hints, lookback);
    const matched = inside.length > 0;
    const complete =
      options.onsetChecked &&
      options.groundChecked &&
      options.groundCoverEndMs !== null &&
      options.nowMs >= eventTime + delayMs &&
      options.groundCoverEndMs >= eventTime + delayMs;
    const status: PositiveBayCheckStatus = matched ? "matched" : complete ? "unmatched" : "pending";
    return { eventTime, status, matched, hints: inside };
  });
}

/** Start of the UTC day (00:00 UTC) for a timestamp in ms. */
export function utcDayStartMs(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** UTC day key YYYY-MM-DD for a timestamp in ms. */
export function utcDayKey(ms: number): string {
  return new Date(utcDayStartMs(ms)).toISOString().slice(0, 10);
}

export interface PositiveBayDaySummary {
  dayStartMs: number;
  total: number;
  matched: number;
  unmatched: number;
  pending: number;
}

/** Day count of checks in the UTC day of nowMs (total = matched + unmatched + pending). */
export function summarizePositiveBayDay(
  checks: PositiveBayEventCheck[],
  nowMs: number,
): PositiveBayDaySummary {
  const dayStartMs = utcDayStartMs(nowMs);
  const dayEndMs = dayStartMs + DAY_MS;
  const inDay = checks.filter((c) => c.eventTime >= dayStartMs && c.eventTime < dayEndMs);
  return {
    dayStartMs,
    total: inDay.length,
    matched: inDay.filter((c) => c.status === "matched").length,
    unmatched: inDay.filter((c) => c.status === "unmatched").length,
    pending: inDay.filter((c) => c.status === "pending").length,
  };
}

export interface PositiveBayData {
  fetchedAt: string;
  series: PositiveBayStationSeries[];
  failed: { code: string; message: string }[];
}

function isoMinute(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19) + "Z";
}

async function fetchPositiveBayStation(
  meta: PositiveBayStation,
  nowMs: number,
  windowMinutes: number,
): Promise<PositiveBayStationSeries> {
  const id = `${meta.code.toLowerCase()}/best-avail/PT1M/xyzf`;
  const infoRes = await fetch(`${HAPI}/info?id=${id}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!infoRes.ok) throw new Error(`HTTP ${infoRes.status} (Info)`);
  const info = (await infoRes.json()) as { stopDate?: string };
  const stopMs = info.stopDate ? Date.parse(info.stopDate) : NaN;
  if (!Number.isFinite(stopMs)) throw new Error("Kein Datenende gemeldet");
  const endMs = Math.min(
    Math.floor(nowMs / MINUTE_MS) * MINUTE_MS,
    Math.floor(stopMs / MINUTE_MS) * MINUTE_MS,
  );
  const startMs = endMs - (windowMinutes - 1) * MINUTE_MS;
  const url =
    `${HAPI}/data?id=${id}` +
    `&time.min=${isoMinute(startMs)}&time.max=${isoMinute(endMs)}`;
  const res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const times: number[] = [];
  const x: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!/^\d{4}-/.test(line)) continue;
    const p = line.split(",");
    const t = Date.parse(p[0]);
    const v = Number(p[1]);
    if (Number.isFinite(t) && Number.isFinite(v) && Math.abs(v) < 90_000) {
      times.push(t);
      x.push(v);
    }
  }
  if (times.length < 30) throw new Error("Zu wenige gültige Werte");
  return { code: meta.code, times, x };
}

/**
 * Fetch the last windowMinutes (default POSITIVE_BAY_WINDOW_MINUTES) of 1-min X for
 * all seven stations. A longer window serves the 24-hour chart and the UTC day
 * count of the live match. codes limits the request to selected stations (for
 * retrying only failed stations).
 */
export async function fetchPositiveBay(
  nowMs = Date.now(),
  windowMinutes = POSITIVE_BAY_WINDOW_MINUTES,
  codes?: string[],
): Promise<PositiveBayData> {
  const wanted = codes ? new Set(codes) : null;
  const stations = POSITIVE_BAY_STATIONS.filter((s) => !wanted || wanted.has(s.code));
  const results = await Promise.allSettled(
    stations.map((s) => fetchPositiveBayStation(s, nowMs, windowMinutes)),
  );
  const series: PositiveBayStationSeries[] = [];
  const failed: { code: string; message: string }[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") series.push(r.value);
    else {
      failed.push({
        code: stations[i].code,
        message: r.reason instanceof Error ? r.reason.message : "Fehler",
      });
    }
  });
  return { fetchedAt: new Date().toISOString(), series, failed };
}
