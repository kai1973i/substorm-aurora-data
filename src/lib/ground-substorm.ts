/**
 * Ground-based substorm detection with magnetometers at one geomagnetic
 * latitude band (auroral-zone chain).
 *
 * Method (see VALIDATION.md, "Bodenbasierte Substurmerkennung"):
 * - Stations at 62.9-68.9 degrees dipole geomagnetic latitude (pole 80.85 N,
 *   72.76 W), spread over longitudes from Alaska to Europe (about 63-69
 *   degrees geomagnetic latitude, "one latitude ring"). The station catalog
 *   (historical 2016 ring and live ring with sources) is data and lives in
 *   public/data/ground-ring-stations.json; live fetching and parsing are
 *   PWA-owned and not part of this shared core.
 * - For each station and minute t, deltaX(t) = X(t) - median(X over
 *   [t-120 min, t-60 min]). The 60-minute lag keeps the onset bay itself out
 *   of the reference.
 * - IL(t) = minimum of deltaX(t) over all stations with valid data (lower
 *   envelope, similar to the IL index of Newell & Gjerloev 2011). At least
 *   3 stations must have valid data.
 * - Ground onsets use the Newell & Gjerloev (2011) onset criteria (the same
 *   rules as for AL in scripts/evaluate-live-log.mts) applied to IL. In
 *   addition, at least two stations must drop by more than 15 nT within
 *   1-3 minutes around the onset, so a single-station outlier cannot trigger
 *   a ground onset.
 *
 * Data are provisional. The detection is independent of the solar-wind
 * forecast probability and is not an official warning.
 */

export interface RingStation {
  code: string;
  name: string;
  latitude: number;
  longitude: number;
  /** Dipole geomagnetic latitude in degrees (pole 80.85 N, 72.76 W). */
  geomagLatitude: number;
}

export const RING_BASELINE_FROM_MIN = 120;
export const RING_BASELINE_TO_MIN = 60;
export const RING_MIN_BASELINE_VALUES = 30;
export const RING_MIN_STATIONS = 3;
/** Minimum number of stations that must drop to confirm a ground onset. */
export const RING_ONSET_CONFIRM_STATIONS = 2;
/** Minimum station drop (nT) within 1-3 minutes for onset confirmation. */
export const RING_ONSET_CONFIRM_DROP_NT = 15;
export const RING_WINDOW_MINUTES = 360;
export const RING_DISPLAY_MINUTES = 180;
/** An onset counts as "recent" for this many minutes. */
export const ONSET_RECENT_MINUTES = 90;

const MINUTE_MS = 60_000;

export interface RingStationSeries {
  code: string;
  /** UTC timestamps in ms. */
  times: number[];
  /** X component (geographic north) in nT. */
  x: number[];
}

export interface RingAnalysis {
  startMs: number;
  endMs: number;
  /** Minute grid, oldest first. */
  times: number[];
  /** Lower envelope of deltaX in nT (negative = negative bay), or null. */
  il: (number | null)[];
  /** Station with the lowest deltaX at each minute. */
  lowest: (string | null)[];
  /** Number of stations with valid deltaX at each minute. */
  stationCount: number[];
  /** DeltaX per station code. */
  delta: Record<string, (number | null)[]>;
  /** Ground onset times in ms. */
  onsets: number[];
  /** Stations with valid deltaX in the analysis window. */
  usedStations: string[];
  /** Index of the last minute with a valid IL, or -1. */
  lastValidIndex: number;
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 0 ? (values[mid - 1] + values[mid]) / 2 : values[mid];
}

/**
 * Newell & Gjerloev (2011) onset criteria on a 1-min series (e.g. AL or IL):
 * decrease by more than 15/30/45 nT in 1/2/3 minutes and a mean decrease of
 * more than 100 nT over the following 26 minutes. At least 21 of the 26
 * minutes must be valid. 30-minute refractory period. An optional confirm
 * callback can reject a candidate (for example a single-station outlier).
 */
export function detectOnsets(
  times: number[],
  values: (number | null)[],
  confirm?: (index: number) => boolean,
): number[] {
  const onsets: number[] = [];
  let last = -Infinity;
  const n = Math.min(times.length, values.length);
  for (let i = 0; i + 30 < n; i++) {
    const a0 = values[i];
    if (a0 === null || !Number.isFinite(a0)) continue;
    const a1 = values[i + 1];
    const a2 = values[i + 2];
    const a3 = values[i + 3];
    if (a1 === null || a2 === null || a3 === null) continue;
    if (!Number.isFinite(a1) || !Number.isFinite(a2) || !Number.isFinite(a3)) continue;
    if (a1 - a0 < -15 && a2 - a0 < -30 && a3 - a0 < -45) {
      let sum = 0;
      let cnt = 0;
      for (let j = i + 4; j <= i + 29; j++) {
        const v = values[j];
        if (v !== null && Number.isFinite(v)) {
          sum += v;
          cnt++;
        }
      }
      if (cnt >= 21 && sum / cnt - a0 < -100 && (!confirm || confirm(i))) {
        const t = times[i];
        if (t - last >= 30 * MINUTE_MS) {
          onsets.push(t);
          last = t;
        }
      }
    }
  }
  return onsets;
}

/** Stations with a drop of more than RING_ONSET_CONFIRM_DROP_NT in 1-3 min. */
function countDroppingStations(
  active: { code: string; d: (number | null)[] }[],
  index: number,
): number {
  let count = 0;
  for (const station of active) {
    const start = station.d[index];
    if (start === null) continue;
    let drops = false;
    for (let k = 1; k <= 3; k++) {
      const later = station.d[index + k];
      if (later !== null && later - start < -RING_ONSET_CONFIRM_DROP_NT) {
        drops = true;
        break;
      }
    }
    if (drops) count++;
  }
  return count;
}

/**
 * Analyse the latitude ring on a 1-min grid ending at endMs.
 * minutes is the number of grid minutes (default 6 hours: 2 hours for the
 * baseline lookback plus 3 hours of displayed history plus margin).
 */
export function analyzeRing(
  series: RingStationSeries[],
  endMs: number,
  minutes = RING_WINDOW_MINUTES,
): RingAnalysis {
  const gridEnd = Math.floor(endMs / MINUTE_MS) * MINUTE_MS;
  const startMs = gridEnd - (minutes - 1) * MINUTE_MS;
  const times: number[] = new Array(minutes);
  for (let i = 0; i < minutes; i++) times[i] = startMs + i * MINUTE_MS;

  const delta: Record<string, (number | null)[]> = {};
  const il: (number | null)[] = new Array(minutes).fill(null);
  const lowest: (string | null)[] = new Array(minutes).fill(null);
  const stationCount: number[] = new Array(minutes).fill(0);
  const usedStations: string[] = [];
  const active: { code: string; d: (number | null)[] }[] = [];

  for (const s of series) {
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
    let any = false;
    for (let i = RING_BASELINE_FROM_MIN; i < minutes; i++) {
      const cur = raw[i];
      if (cur === null) continue;
      const windowVals: number[] = [];
      const from = i - RING_BASELINE_FROM_MIN;
      const to = i - RING_BASELINE_TO_MIN;
      for (let j = from; j <= to; j++) {
        const v = raw[j];
        if (v !== null) windowVals.push(v);
      }
      if (windowVals.length < RING_MIN_BASELINE_VALUES) continue;
      d[i] = +(cur - median(windowVals)).toFixed(2);
      any = true;
    }
    delta[s.code] = d;
    if (any) {
      usedStations.push(s.code);
      active.push({ code: s.code, d });
    }
  }

  for (let i = 0; i < minutes; i++) {
    let min: number | null = null;
    let minCode: string | null = null;
    let count = 0;
    for (const st of active) {
      const v = st.d[i];
      if (v === null) continue;
      count++;
      if (min === null || v < min) {
        min = v;
        minCode = st.code;
      }
    }
    if (count >= RING_MIN_STATIONS && min !== null) {
      il[i] = min;
      lowest[i] = minCode;
      stationCount[i] = count;
    }
  }

  let lastValidIndex = -1;
  for (let i = minutes - 1; i >= 0; i--) {
    if (il[i] !== null) {
      lastValidIndex = i;
      break;
    }
  }

  return {
    startMs,
    endMs: gridEnd,
    times,
    il,
    lowest,
    stationCount,
    delta,
    onsets: detectOnsets(
      times,
      il,
      (i) => countDroppingStations(active, i) >= RING_ONSET_CONFIRM_STATIONS,
    ),
    usedStations,
    lastValidIndex,
  };
}

export interface RingState {
  /** Latest IL value in the window, or null. */
  indexNow: number | null;
  indexTime: number | null;
  lowestStation: string | null;
  /** Age of the latest value in minutes relative to nowMs. */
  ageMinutes: number | null;
  /** Onsets in the display window (last RING_DISPLAY_MINUTES). */
  recentOnsets: number[];
  /** Last onset at any time in the analysis window. */
  lastOnset: number | null;
  /** True if an onset lies within ONSET_RECENT_MINUTES before the latest data. */
  active: boolean;
}

export function ringState(analysis: RingAnalysis, nowMs: number): RingState {
  const i = analysis.lastValidIndex;
  const indexNow = i >= 0 ? analysis.il[i] : null;
  const indexTime = i >= 0 ? analysis.times[i] : null;
  const recentFrom = nowMs - RING_DISPLAY_MINUTES * MINUTE_MS;
  const recentOnsets = analysis.onsets.filter((t) => t >= recentFrom && t <= nowMs);
  const lastOnset = analysis.onsets.length ? analysis.onsets[analysis.onsets.length - 1] : null;
  const refTime = indexTime ?? nowMs;
  const active = lastOnset !== null && refTime - lastOnset <= ONSET_RECENT_MINUTES * MINUTE_MS;
  return {
    indexNow,
    indexTime,
    lowestStation: i >= 0 ? analysis.lowest[i] : null,
    ageMinutes: indexTime !== null ? (nowMs - indexTime) / MINUTE_MS : null,
    recentOnsets,
    lastOnset,
    active,
  };
}
