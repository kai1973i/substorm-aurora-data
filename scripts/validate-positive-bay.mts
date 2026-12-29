/**
 * Validate the positive bay index (src/lib/positive-bay.ts) against AL onsets.
 *
 * Input (not in the repository):
 *   --month-dir DIR   DIR/<code>_<year>-<MM>.csv, 1-min INTERMAGNET xyzf data
 *                     from BGS GIN HAPI (columns Time,X,Y,Z,F), April 30 plus
 *                     May-October of the evaluated year.
 *   --al-dir DIR      DIR/kyoto_<year>.csv, 1-min WDC Kyoto min_ae
 *                     (columns time, AE, AL, AU, AO, version).
 *   --out FILE        default public/data/validation-positive-bay.json.
 *
 * Only periods before the locked test window 2026-11-01 are accepted. Every
 * timestamp at or after the holdout start is rejected before evaluation.
 *
 * Run:
 *   node --experimental-strip-types scripts/validate-positive-bay.mts \
 *     --month-dir /tmp/pbi-data/months --al-dir /tmp/pbi-data/al
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { detectOnsets } from "../src/lib/ground-substorm.ts";
import { HOLDOUT_START_MS } from "../src/lib/holdout-guard.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const MONTH_DIR = arg("month-dir", "/tmp/pbi-data/months");
const AL_DIR = arg("al-dir", "/tmp/pbi-data/al");
const OUT = arg("out", "public/data/validation-positive-bay.json");
const MIN = 60_000;
const DAY = 184;

const STATIONS = [
  { code: "NGK", name: "Niemegk, Deutschland", latitude: 52.07, longitude: 12.68 },
  { code: "DOU", name: "Dourbes, Belgien", latitude: 50.1, longitude: 4.6 },
  { code: "FRD", name: "Fredericksburg, USA", latitude: 38.2, longitude: -77.37 },
  { code: "BOU", name: "Boulder, USA", latitude: 40.14, longitude: -105.24 },
  { code: "KAK", name: "Kakioka, Japan", latitude: 36.23, longitude: 140.19 },
  { code: "CNB", name: "Canberra, Australien", latitude: -35.32, longitude: 149.37 },
  { code: "HON", name: "Honolulu, USA", latitude: 21.32, longitude: -158.0 },
  { code: "PPT", name: "Papeete, Französisch-Polynesien", latitude: -17.57, longitude: -149.6 },
];
const BASE_CODES = ["NGK", "DOU", "FRD", "BOU", "KAK", "CNB"];
/** Live station set: six middle-latitude stations plus Honolulu (Pacific gap). */
const FINAL_CODES = [...BASE_CODES, "HON"];
const ALL_CODES = [...FINAL_CODES, "PPT"];
const THRESHOLDS = [10, 15, 20, 25];
const PRIMARY_THRESHOLD = 15;
/** Chosen after this offline check (see VALIDATION.md): wider night sector and 2 stations. */
const PRIMARY_NIGHT = { start: 20, end: 4 };
const PRIMARY_MIN_STATIONS = 2;
const REFRACTORY_MIN = 30;

const round = (x: number | null, d = 4): number | null => {
  if (x === null || !Number.isFinite(x)) return null;
  const f = 10 ** d;
  return Math.round(x * f) / f;
};

function clean(value: number): number {
  return Number.isFinite(value) && Math.abs(value) < 90_000 ? value : NaN;
}

function localMinutes(longitude: number, t: number): number {
  const utcMinute = Math.floor(t / MIN) + longitude * 4;
  return ((utcMinute % 1440) + 1440) % 1440;
}

function inNight(longitude: number, t: number, start: number, end: number): boolean {
  const hour = localMinutes(longitude, t) / 60;
  return hour >= start || hour < end;
}

interface YearData {
  t0: number;
  t1: number;
  times: number[];
  delta: Record<string, (number | null)[]>;
  stationValidShare: Record<string, number>;
  alOnsets: number[];
}

function loadYear(year: number): YearData {
  const t0 = Date.UTC(year, 4, 1, 0, 0);
  const t1 = Date.UTC(year, 10, 1, 0, 0);
  if (t1 > HOLDOUT_START_MS) {
    throw new Error(`Zeitraum ${new Date(t1).toISOString()} überschneidet das gesperrte Testfenster.`);
  }
  const dataStart = Date.UTC(year, 3, 30, 0, 0);
  const N = Math.round((t1 - dataStart) / MIN);
  const times = Array.from({ length: N }, (_, i) => dataStart + i * MIN);
  const delta: Record<string, (number | null)[]> = {};
  const stationValidShare: Record<string, number> = {};

  for (const s of STATIONS) {
    const raw: (number | null)[] = new Array(N).fill(null);
    for (let m = 4; m <= 10; m++) {
      const mm = String(m).padStart(2, "0");
      const file = join(MONTH_DIR, `${s.code.toLowerCase()}_${year}-${mm}.csv`);
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
        if (!/^\d{4}-/.test(line)) continue;
        const p = line.split(",");
        const t = Date.parse(p[0]);
        if (!Number.isFinite(t)) continue;
        if (t >= HOLDOUT_START_MS) continue;
        const v = clean(Number(p[1]));
        if (!Number.isFinite(v)) continue;
        const idx = Math.round((t - dataStart) / MIN);
        if (idx < 0 || idx >= N) continue;
        raw[idx] = v;
      }
    }
    const d: (number | null)[] = new Array(N).fill(null);
    const sorted: number[] = [];
    const insertSorted = (value: number) => {
      let lo = 0;
      let hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid] < value) lo = mid + 1;
        else hi = mid;
      }
      sorted.splice(lo, 0, value);
    };
    const removeSorted = (value: number) => {
      let lo = 0;
      let hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid] < value) lo = mid + 1;
        else hi = mid;
      }
      if (lo < sorted.length && sorted[lo] === value) sorted.splice(lo, 1);
    };
    const median = () =>
      sorted.length % 2 === 0 ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2 : sorted[(sorted.length - 1) / 2];
    let valid = 0;
    for (let i = 0; i < N; i++) {
      const addIdx = i - 60;
      const removeIdx = i - 121;
      if (addIdx >= 0) {
        const v = raw[addIdx];
        if (v !== null) insertSorted(v);
      }
      if (removeIdx >= 0) {
        const v = raw[removeIdx];
        if (v !== null) removeSorted(v);
      }
      const cur = raw[i];
      if (cur === null) continue;
      if (sorted.length < 30) continue;
      const v = cur - median();
      if (!Number.isFinite(v) || Math.abs(v) > 1000) continue;
      d[i] = v;
      if (times[i] >= t0 && times[i] < t1) valid++;
    }
    delta[s.code] = d;
    stationValidShare[s.code] = valid / (DAY * 1440);
  }

  const alFile = join(AL_DIR, `kyoto_${year}.csv`);
  if (!existsSync(alFile)) throw new Error(`AL-Datei fehlt: ${alFile}`);
  const alTimes: number[] = [];
  const alValues: (number | null)[] = [];
  for (const line of readFileSync(alFile, "utf8").split(/\r?\n/)) {
    if (!/^\d{4}-/.test(line)) continue;
    const p = line.split(",");
    const t = Date.parse(p[0]);
    if (!Number.isFinite(t) || t >= HOLDOUT_START_MS) continue;
    const al = Number(p[2]);
    alTimes.push(t);
    alValues.push(Number.isFinite(al) && Math.abs(al) < 99999 ? al : null);
  }
  const alOnsets = detectOnsets(alTimes, alValues).filter((t) => t >= t0 && t < t1);
  return { t0, t1, times, delta, stationValidShare, alOnsets };
}

interface EvalOptions {
  codes: string[];
  threshold: number;
  nightStart: number;
  nightEnd: number;
  minStations: number;
}

function evaluate(year: YearData, opt: EvalOptions) {
  const { t0, t1, times, delta, alOnsets } = year;
  const total = Math.round((t1 - t0) / MIN);
  const offset = Math.round((t0 - times[0]) / MIN);
  const index: (number | null)[] = new Array(total).fill(null);
  const strong: number[] = new Array(total).fill(0);
  let validMinutes = 0;
  let nightMinutes = 0;
  for (let i = 0; i < total; i++) {
    const t = t0 + i * MIN;
    const gi = offset + i;
    let max: number | null = null;
    let count = 0;
    let over = 0;
    for (const code of opt.codes) {
      const meta = STATIONS.find((s) => s.code === code)!;
      if (!inNight(meta.longitude, t, opt.nightStart, opt.nightEnd)) continue;
      nightMinutes++;
      const v = delta[code]?.[gi];
      if (v === null || v === undefined) continue;
      count++;
      if (max === null || v > max) max = v;
      if (v >= opt.threshold) over++;
    }
    if (max !== null) {
      index[i] = max;
      strong[i] = over;
      validMinutes++;
    }
  }

  // Events: new crossing above threshold with enough strong stations.
  const events: number[] = [];
  const eventPeaks: number[] = [];
  const eventStrong: number[] = [];
  let lastEvent: number | null = null;
  for (let i = 0; i < total; i++) {
    const v = index[i];
    const ok = v !== null && v >= opt.threshold && strong[i] >= opt.minStations;
    if (!ok) continue;
    const prev = i > 0 ? index[i - 1] : null;
    const prevStrong = i > 0 ? strong[i - 1] : 0;
    const prevOk = prev !== null && prev >= opt.threshold && prevStrong >= opt.minStations;
    if (prevOk) continue;
    const t = t0 + i * MIN;
    if (lastEvent !== null && t - lastEvent < REFRACTORY_MIN * MIN) continue;
    events.push(t);
    eventPeaks.push(v);
    eventStrong.push(strong[i]);
    lastEvent = t;
  }

  // Onset windows: [onset - 5, onset + 25].
  const inOnsetWindow: boolean[] = new Array(total).fill(false);
  for (const T of alOnsets) {
    const from = Math.max(0, Math.round((T - 5 * MIN - t0) / MIN));
    const to = Math.min(total - 1, Math.round((T + 25 * MIN - t0) / MIN));
    for (let i = from; i <= to; i++) inOnsetWindow[i] = true;
  }

  let confirmed = 0;
  let controlOver = 0;
  let controlValid = 0;
  let minutesOver = 0;
  let minutesOverInWindow = 0;
  const peaks: number[] = [];
  const lags: number[] = [];
  for (const T of alOnsets) {
    const from = Math.round((T - 5 * MIN - t0) / MIN);
    const to = Math.round((T + 25 * MIN - t0) / MIN);
    let peak: number | null = null;
    let peakTime: number | null = null;
    for (let i = Math.max(0, from); i <= Math.min(total - 1, to); i++) {
      const v = index[i];
      if (v === null) continue;
      if (peak === null || v > peak) {
        peak = v;
        peakTime = t0 + i * MIN;
      }
    }
    if (peak !== null && peak >= opt.threshold) confirmed++;
    const pFrom = Math.max(0, Math.round((T - 10 * MIN - t0) / MIN));
    const pTo = Math.min(total - 1, Math.round((T + 35 * MIN - t0) / MIN));
    let wPeak: number | null = null;
    let wTime: number | null = null;
    for (let i = pFrom; i <= pTo; i++) {
      const v = index[i];
      if (v === null) continue;
      if (wPeak === null || v > wPeak) {
        wPeak = v;
        wTime = t0 + i * MIN;
      }
    }
    if (wPeak !== null) peaks.push(wPeak);
    if (wPeak !== null && wTime !== null) lags.push((wTime - T) / MIN);
  }
  for (let i = 0; i < total; i++) {
    const v = index[i];
    if (v === null) continue;
    if (!inOnsetWindow[i]) {
      controlValid++;
      if (v >= opt.threshold) controlOver++;
    }
    if (v >= opt.threshold) {
      minutesOver++;
      if (inOnsetWindow[i]) minutesOverInWindow++;
    }
  }

  const onsiteMatchWindow = (event: number) =>
    alOnsets.some((T) => event >= T - 10 * MIN && event <= T + 30 * MIN);
  const matchedEvents = events.filter(onsiteMatchWindow).length;
  const unmatchedEvents = events.length - matchedEvents;
  const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);

  return {
    thresholdNt: opt.threshold,
    minStations: opt.minStations,
    nightSector: `${opt.nightStart}–${String(opt.nightEnd).padStart(2, "0")}`,
    stations: opt.codes,
    pbiValidShare: round(validMinutes / total),
    nightStationCoverage: round(nightMinutes / (total * opt.codes.length)),
    confirmedShare: alOnsets.length ? round(confirmed / alOnsets.length) : null,
    controlMinuteShare: controlValid ? round(controlOver / controlValid) : null,
    minutePpv: minutesOver ? round(minutesOverInWindow / minutesOver) : null,
    eventsPerDay: round(events.length / DAY, 2),
    eventMatchShare: events.length ? round(matchedEvents / events.length) : null,
    unmatchedEventsPerDay: round(unmatchedEvents / DAY, 2),
    medianPeakNt: round(median(peaks), 1),
    medianLagMinutes: round(median(lags), 1),
  };
}

const result: Record<string, unknown> = {
  schema: "positive-bay-validation/1",
  generatedAt: new Date().toISOString(),
  method: {
    baselineFromMin: 120,
    baselineToMin: 60,
    minBaselineValues: 30,
    refractoryMinutes: REFRACTORY_MIN,
    stations: FINAL_CODES,
    nightSectorLocal:
      "20–04 Uhr lokale mittlere Sonnenzeit (UTC + Länge * 4 min); gewählt nach der Offline-Prüfung vor dem Testfenster",
    minStationsForEvent: PRIMARY_MIN_STATIONS,
    matching:
      "AL-Onset bestätigt bei Index >= Schwelle in [Onset-5, Onset+25] min; Ereignis passt bei [Onset-10, Onset+30] min",
    thresholdsNt: THRESHOLDS,
    testWindow: "vor 2026-11-01T00:00:00Z; Zeitstempel ab Testfenster werden abgewiesen",
  },
  periods: {},
};

for (const year of [2026, 2025]) {
  const key = `mayOct${year}`;
  const yd = loadYear(year);
  const primary: EvalOptions = {
    codes: FINAL_CODES,
    threshold: PRIMARY_THRESHOLD,
    nightStart: PRIMARY_NIGHT.start,
    nightEnd: PRIMARY_NIGHT.end,
    minStations: PRIMARY_MIN_STATIONS,
  };
  const base = evaluate(yd, primary);
  const thresholds = THRESHOLDS.map((threshold) =>
    evaluate(yd, { ...primary, threshold }),
  );
  const stationRules = [1, 2, 3].map((minStations) =>
    evaluate(yd, { ...primary, minStations }),
  );
  const variants = [
    {
      label: "Bisher: 6 Stationen, Nachtsektor 21–03, ab 1 Station",
      opt: { ...primary, codes: BASE_CODES, nightStart: 21, nightEnd: 3, minStations: 1 },
    },
    {
      label: "6 Stationen, 21–03, ab 2 Stationen",
      opt: { ...primary, codes: BASE_CODES, nightStart: 21, nightEnd: 3 },
    },
    {
      label: "7 Stationen (+HON), 21–03, ab 2 Stationen",
      opt: { ...primary, nightStart: 21, nightEnd: 3 },
    },
    {
      label: "6 Stationen, 20–04, ab 2 Stationen",
      opt: { ...primary, codes: BASE_CODES },
    },
    { label: "Gewählt: 7 Stationen (+HON), 20–04, ab 2 Stationen", opt: primary },
    {
      label: "8 Stationen (+HON, +PPT), 20–04, ab 2 Stationen",
      opt: { ...primary, codes: ALL_CODES },
    },
    {
      label: "8 Stationen (+HON, +PPT), 21–03, ab 2 Stationen",
      opt: { ...primary, codes: ALL_CODES, nightStart: 21, nightEnd: 3 },
    },
  ].map(({ label, opt }) => ({ label, ...evaluate(yd, opt) }));
  (result.periods as Record<string, unknown>)[key] = {
    label: `Mai–Okt ${year}`,
    start: new Date(yd.t0).toISOString(),
    endExclusive: new Date(yd.t1).toISOString(),
    days: DAY,
    alOnsets: yd.alOnsets.length,
    alOnsetsPerDay: round(yd.alOnsets.length / DAY, 2),
    stationValidShare: Object.fromEntries(
      Object.entries(yd.stationValidShare).map(([code, value]) => [code, round(value)]),
    ),
    thresholdNt: PRIMARY_THRESHOLD,
    ...base,
    thresholds,
    stationRules,
    variants,
  };
  console.log(
    key,
    "AL", yd.alOnsets.length,
    "confirmed", base.confirmedShare,
    "events/day", base.eventsPerDay,
    "valid", base.pbiValidShare,
  );
  for (const v of variants) {
    console.log("  VARIANT", v.label, JSON.stringify({
      confirmedShare: v.confirmedShare,
      controlMinuteShare: v.controlMinuteShare,
      eventsPerDay: v.eventsPerDay,
      unmatchedEventsPerDay: v.unmatchedEventsPerDay,
      pbiValidShare: v.pbiValidShare,
      medianLagMinutes: v.medianLagMinutes,
    }));
  }
  for (const r of stationRules) {
    console.log("  RULE minStations", r.minStations, JSON.stringify({
      confirmedShare: r.confirmedShare,
      controlMinuteShare: r.controlMinuteShare,
      eventsPerDay: r.eventsPerDay,
      unmatchedEventsPerDay: r.unmatchedEventsPerDay,
    }));
  }
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2) + "\n");
console.log(`Geschrieben: ${OUT}`);
