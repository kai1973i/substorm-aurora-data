/**
 * Validation and comparison report for strict source selection in the main
 * 5-minute pipeline (model 3.0.0 unchanged).
 *
 * Data (all before the locked test window 2026-11-01..2027-10-31):
 *   - ACE 1-minute MAG/SWEPAM archive files (NOAA SWPC archive via NASA
 *     Solarsoft);
 *   - SOLAR-1 1-minute science files from NOAA NCEI for 2026-10-23..26:
 *     `sci_mag-l3_solar1` (MAG L3, GSM b_y/b_z) and `sci_swips-l2_solar1`
 *     (SWiPS L2, proton_v_gse/proton_n), read with the dependency-free
 *     `scripts/lib/nc4-mini.ts`;
 *   - AL labels (1-minute, provisional) from WDC Kyoto HAPI `min_ae`.
 * The script refuses any start/end date at or after 2026-11-01T00:00:00Z
 * before fetching or writing. No OMNI test-window files are used.
 *
 * Two parts:
 *   1. Synthetic handover on real ACE rows (maps, injected gaps, forbidden
 *      rows, clean-reference parity, gap fill 0/10/20/30 min).
 *   2. Real two-source scenario with real SOLAR-1 rows (NCEI) and real ACE
 *      rows, real source switches SOLAR-1 -> ACE -> SOLAR-1 -> ACE, and a
 *      forecast-skill measurement against AL onsets (Newell & Gjerloev 2011).
 *      No raw labels are written to the report, only counts and metrics.
 *
 * Run:
 *   node --experimental-strip-types scripts/validate-live-source.mts \
 *     [--start 2026-10-23] [--days 4] [--cache /tmp/live-source-ace-cache] \
 *     [--solar1-cache /tmp/live-source-solar1-cache] \
 *     [--out public/data/validation-live-source.json]
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  buildLiveSourceForecast,
  buildLiveSourceSeries,
  type LiveSourceId,
} from "../src/lib/live-source.ts";
import { PROB_MODEL } from "../src/lib/probabilistic.ts";
import { runLegacyLivePipeline } from "./lib/legacy-live-pipeline.ts";
import { Nc4File } from "./lib/nc4-mini.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const STEP_MS = 5 * MINUTE_MS;
const TEST_WINDOW_START_MS = Date.UTC(2026, 10, 1, 0, 0, 0); // 2026-11-01T00:00:00Z
const TEST_WINDOW_END_EXCLUSIVE_MS = Date.UTC(2027, 10, 1, 0, 0, 0); // 2027-11-01T00:00:00Z
const GAP_FILL_MINUTES = [0, 10, 20, 30] as const;
const ACE_BASE_URL = "https://sohoftp.nascom.nasa.gov/sdb/goes/ace/daily";
const NCEI_API_BASE = "https://www.ncei.noaa.gov/cloud-access/space-weather-portal/api/v1";
const KYOTO_HAPI_URL = "https://wdc.kugi.kyoto-u.ac.jp/hapi/data";
const EPOCH_1958_MS = 378_691_200_000; // 1958-01-01T00:00:00Z to 1970-01-01T00:00:00Z
const WARMUP_HOURS = 48;
const SIMULATION_HOURS = 36;
const SCAN_WINDOW_MS = 9 * HOUR_MS;
const HORIZON_MS = HOUR_MS;
const AL_COVER_MINUTES = 90; // 60 min target window + 30 min after onset for detection
const PRIMARY_THRESHOLD = 0.5;
const THRESHOLDS = [0.2, 0.3, 0.4, 0.5, 0.6] as const;
const MIN = MINUTE_MS;

interface AceRow {
  t: number;
  by: number;
  bz: number;
  v: number;
  n: number;
}

type Solar1Row = AceRow;

type RawRow = Record<string, unknown>;

interface IndexedRows {
  rows: RawRow[];
  times: number[];
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function dayTag(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}

function swpcTag(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "");
}

function parseSwpcTag(value: unknown): number {
  return typeof value === "string" ? Date.parse(`${value}Z`) : Number.NaN;
}

function assertBeforeTestWindow(ms: number, label: string): void {
  if (!Number.isFinite(ms)) throw new Error(`${label}: ungültiger Zeitpunkt.`);
  if (ms >= TEST_WINDOW_START_MS) {
    throw new Error(
      `${label}: Das gesperrte Testfenster 2026-11-01 bis 2027-10-31 darf nicht geladen oder ausgewertet werden (nur Daten vor dem 01.11.2026).`,
    );
  }
}

async function fetchText(url: string, timeoutMs = 60_000, tries = 3): Promise<string> {
  let last: unknown = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function loadDay(dayMs: number, cacheDir: string): Promise<{ mag: string; sw: string }> {
  const tag = dayTag(dayMs);
  const magPath = join(cacheDir, `${tag}_ace_mag_1m.txt`);
  const swPath = join(cacheDir, `${tag}_ace_swepam_1m.txt`);
  mkdirSync(cacheDir, { recursive: true });
  const get = async (path: string, file: string): Promise<string> => {
    if (existsSync(path)) {
      const cached = readFileSync(path, "utf8");
      if (cached.length > 100) return cached;
    }
    const text = await fetchText(`${ACE_BASE_URL}/${file}`);
    writeFileSync(path, text);
    return text;
  };
  const [mag, sw] = await Promise.all([
    get(magPath, `${tag}_ace_mag_1m.txt`),
    get(swPath, `${tag}_ace_swepam_1m.txt`),
  ]);
  return { mag, sw };
}

async function fetchJson(url: string, timeoutMs = 60_000, tries = 3): Promise<unknown> {
  const text = await fetchText(url, timeoutMs, tries);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("NCEI-Antwort ist kein gültiges JSON.");
  }
}

async function fetchBuffer(url: string, timeoutMs = 120_000, tries = 3): Promise<Buffer> {
  let last: unknown = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

function isoZ(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

function nceiDayString(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "");
}

interface NceiFileEntry {
  id: string;
  time_coverage_start: string;
  file_link: string;
}

function parseNceiTime(value: string): number {
  return Date.parse(/[Zz]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`);
}

async function loadNceiDailyFile(
  product: string,
  dayMs: number,
  cacheDir: string,
): Promise<string> {
  assertBeforeTestWindow(dayMs, "NCEI SOLAR-1 Tag");
  const endMs = dayMs + DAY_MS;
  if (endMs > TEST_WINDOW_START_MS) {
    throw new Error("NCEI-Tagesdatei würde in das gesperrte Testfenster reichen.");
  }
  const path = join(cacheDir, `${product}-${dayTag(dayMs)}.nc`);
  if (existsSync(path) && statSync(path).size > 1000) return path;
  const params = new URLSearchParams({
    sat: "SOLAR-1",
    prod: product,
    start_time: nceiDayString(dayMs),
    end_time: nceiDayString(endMs),
  });
  const payload = await fetchJson(`${NCEI_API_BASE}/files?${params.toString()}`);
  const data =
    typeof payload === "object" && payload !== null && Array.isArray((payload as { data?: unknown }).data)
      ? ((payload as { data: unknown[] }).data)
      : null;
  if (!data) throw new Error(`NCEI /files: unerwartete Antwort für ${product}.`);
  const matches = data.filter((entry): entry is NceiFileEntry => {
    if (typeof entry !== "object" || entry === null) return false;
    const e = entry as Record<string, unknown>;
    return (
      typeof e.id === "string" &&
      typeof e.time_coverage_start === "string" &&
      typeof e.file_link === "string" &&
      parseNceiTime(e.time_coverage_start) === dayMs
    );
  });
  if (matches.length !== 1) {
    throw new Error(
      `NCEI ${product}: ${matches.length} Tagesdateien für ${new Date(dayMs).toISOString().slice(0, 10)} gefunden (erwartet 1).`,
    );
  }
  const link = matches[0].file_link;
  if (!link.startsWith("https://archive.data.noaa.gov/")) {
    throw new Error(`NCEI ${product}: unerwarteter Dateilink.`);
  }
  const buffer = await fetchBuffer(link);
  if (buffer.length <= 1000) throw new Error(`NCEI ${product}: Datei ist leer.`);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(path, buffer);
  return path;
}

interface Solar1Data {
  rows: Solar1Row[];
  magMinutes: number;
  swipsValidMinutes: number;
}

/**
 * Load NCEI SOLAR-1 science MAG L3 and SWiPS L2 daily NetCDF-4 files and join
 * them within SOLAR-1 only (±1 minute, same rule as the live pipeline).
 */
async function loadSolar1(daysMs: number[], cacheDir: string): Promise<Solar1Data> {
  const mag = new Map<number, { by: number; bz: number }>();
  const swips = new Map<number, { v: number; n: number }>();
  for (const dayMs of daysMs) {
    assertBeforeTestWindow(dayMs, "SOLAR-1 Tag");
    const magPath = await loadNceiDailyFile("sci_mag-l3_solar1", dayMs, cacheDir);
    const magFile = new Nc4File(readFileSync(magPath));
    const timeMin = magFile.dataset("time_min");
    const bGsm = magFile.dataset("b_gsm_min");
    if (
      timeMin.dims.length !== 1 ||
      bGsm.dims.length !== 2 ||
      bGsm.dims[1] !== 3 ||
      bGsm.dims[0] !== timeMin.dims[0]
    ) {
      throw new Error("NCEI SOLAR-1 MAG: unerwartete Dataset-Formen.");
    }
    for (let i = 0; i < timeMin.dims[0]; i++) {
      const us = timeMin.data[i];
      if (!Number.isFinite(us) || us <= 0) continue;
      const ms = Math.round(us / 1000) - EPOCH_1958_MS;
      if (ms < dayMs || ms >= dayMs + DAY_MS) continue;
      const by = bGsm.data[i * 3 + 1];
      const bz = bGsm.data[i * 3 + 2];
      if (
        !Number.isFinite(by) ||
        !Number.isFinite(bz) ||
        Math.abs(by) > 900 ||
        Math.abs(bz) > 900
      ) {
        continue;
      }
      const minute = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
      mag.set(minute, { by, bz });
    }

    const swipsPath = await loadNceiDailyFile("sci_swips-l2_solar1", dayMs, cacheDir);
    const swipsFile = new Nc4File(readFileSync(swipsPath));
    const sweepTime = swipsFile.dataset("sweep_mid_time");
    const protonN = swipsFile.dataset("proton_n");
    const protonV = swipsFile.dataset("proton_v_gse");
    if (
      sweepTime.dims.length !== 1 ||
      protonN.dims.length !== 1 ||
      protonV.dims.length !== 2 ||
      protonV.dims[1] !== 3 ||
      protonN.dims[0] !== sweepTime.dims[0] ||
      protonV.dims[0] !== sweepTime.dims[0]
    ) {
      throw new Error("NCEI SOLAR-1 SWiPS: unerwartete Dataset-Formen.");
    }
    for (let i = 0; i < sweepTime.dims[0]; i++) {
      const us = sweepTime.data[i];
      if (!Number.isFinite(us) || us <= 0) continue;
      const n = protonN.data[i];
      const vx = protonV.data[i * 3];
      const vy = protonV.data[i * 3 + 1];
      const vz = protonV.data[i * 3 + 2];
      const speed = Math.hypot(vx, vy, vz);
      if (
        !Number.isFinite(n) ||
        n < 0 ||
        n > 999 ||
        !Number.isFinite(speed) ||
        speed < 50 ||
        speed > 5000
      ) {
        continue;
      }
      const ms = Math.round(us / 1000) - EPOCH_1958_MS;
      if (ms < dayMs - 2 * MINUTE_MS || ms >= dayMs + DAY_MS + 2 * MINUTE_MS) continue;
      const minute = Math.round(ms / MINUTE_MS) * MINUTE_MS;
      swips.set(minute, { v: speed, n });
    }
  }

  const rows: Solar1Row[] = [];
  const magMinutes = [...mag.keys()].sort((a, b) => a - b);
  for (const minute of magMinutes) {
    const b = mag.get(minute) as { by: number; bz: number };
    const wind = swips.get(minute) ?? swips.get(minute - MINUTE_MS) ?? swips.get(minute + MINUTE_MS);
    if (!wind) continue;
    rows.push({ t: minute, by: b.by, bz: b.bz, v: wind.v, n: wind.n });
  }
  return { rows, magMinutes: mag.size, swipsValidMinutes: swips.size };
}

interface AlLabels {
  values: Map<number, number>;
  minutes: number;
}

/** Load 1-minute provisional AL (WDC Kyoto HAPI min_ae) before the test window. */
async function loadAlLabels(
  startMs: number,
  endExclusiveMs: number,
  cacheDir: string,
): Promise<AlLabels> {
  assertBeforeTestWindow(startMs, "AL-Start");
  if (endExclusiveMs > TEST_WINDOW_START_MS) {
    throw new Error("AL-Zeitfenster darf nicht in das gesperrte Testfenster reichen.");
  }
  const path = join(cacheDir, `kyoto-min_ae-${dayTag(startMs)}-${dayTag(endExclusiveMs)}.csv`);
  mkdirSync(cacheDir, { recursive: true });
  let text: string | null = null;
  if (existsSync(path)) {
    const cached = readFileSync(path, "utf8");
    if (cached.length > 1000) text = cached;
  }
  if (text === null) {
    const params = new URLSearchParams({
      id: "min_ae",
      "time.min": isoZ(startMs),
      "time.max": isoZ(endExclusiveMs),
    });
    text = await fetchText(`${KYOTO_HAPI_URL}?${params.toString()}`, 180_000, 3);
    writeFileSync(path, text);
  }
  const values = new Map<number, number>();
  for (const line of text.split(/\r?\n/)) {
    if (!/^\d{4}-/.test(line)) continue;
    const p = line.split(",");
    const t = Date.parse(p[0]);
    const al = Number(p[2]);
    if (
      Number.isFinite(t) &&
      Number.isFinite(al) &&
      Math.abs(al) < 99999 &&
      t >= startMs &&
      t < endExclusiveMs
    ) {
      values.set(t, al);
    }
  }
  return { values, minutes: values.size };
}

/** AL onsets with Newell & Gjerloev (2011) criteria, identical to the live evaluation. */
function findAlOnsets(values: Map<number, number>, startMs: number, endExclusiveMs: number): number[] {
  const count = Math.round((endExclusiveMs - startMs) / MINUTE_MS);
  const times: number[] = [];
  const al: number[] = [];
  for (let i = 0; i < count; i++) {
    const t = startMs + i * MINUTE_MS;
    times.push(t);
    al.push(values.get(t) ?? Number.NaN);
  }
  const onsets: number[] = [];
  let last = -Infinity;
  for (let i = 0; i + 30 < al.length; i++) {
    const a0 = al[i];
    if (!Number.isFinite(a0)) continue;
    if (
      Number.isFinite(al[i + 1]) &&
      Number.isFinite(al[i + 2]) &&
      Number.isFinite(al[i + 3]) &&
      al[i + 1] - a0 < -15 &&
      al[i + 2] - a0 < -30 &&
      al[i + 3] - a0 < -45
    ) {
      let sum = 0;
      let cnt = 0;
      let ok = true;
      for (let j = i + 4; j <= i + 29; j++) {
        if (!Number.isFinite(al[j])) {
          ok = false;
          break;
        }
        sum += al[j];
        cnt++;
      }
      if (ok && sum / cnt - a0 < -100) {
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

function alCovers(values: Map<number, number>, tEarthMs: number): boolean {
  for (let m = 0; m <= AL_COVER_MINUTES; m++) {
    if (!values.has(tEarthMs + m * MINUTE_MS)) return false;
  }
  return true;
}

function parseAceDay(magText: string, swText: string, dayMs: number): AceRow[] {
  const magMap = new Map<number, { by: number; bz: number }>();
  for (const line of magText.split(/\r?\n/)) {
    if (!/^\d{4}\s+\d{2}\s+\d{2}\s+\d{4}/.test(line)) continue;
    const p = line.trim().split(/\s+/);
    const t = Date.UTC(+p[0], +p[1] - 1, +p[2], +p[3].slice(0, 2), +p[3].slice(2, 4));
    assertBeforeTestWindow(t, "ACE MAG");
    if (t < dayMs || t >= dayMs + DAY_MS) continue;
    if (Number(p[6]) !== 0) continue;
    const by = Number(p[8]);
    const bz = Number(p[9]);
    if (!Number.isFinite(by) || !Number.isFinite(bz) || Math.abs(by) > 999 || Math.abs(bz) > 999) {
      continue;
    }
    magMap.set(t, { by, bz });
  }
  const out: AceRow[] = [];
  for (const line of swText.split(/\r?\n/)) {
    if (!/^\d{4}\s+\d{2}\s+\d{2}\s+\d{4}/.test(line)) continue;
    const p = line.trim().split(/\s+/);
    const t = Date.UTC(+p[0], +p[1] - 1, +p[2], +p[3].slice(0, 2), +p[3].slice(2, 4));
    assertBeforeTestWindow(t, "ACE SWEPAM");
    if (t < dayMs || t >= dayMs + DAY_MS) continue;
    if (Number(p[6]) !== 0) continue;
    const n = Number(p[7]);
    const v = Number(p[8]);
    if (!Number.isFinite(n) || !Number.isFinite(v) || n < 0 || n > 999 || v < 50 || v > 5000) {
      continue;
    }
    const mag = magMap.get(t);
    if (!mag) continue;
    out.push({ t, by: mag.by, bz: mag.bz, v, n });
  }
  return out;
}

function swpcPair(row: AceRow, source: string, active: boolean): { mag: RawRow; wind: RawRow } {
  return {
    mag: {
      time_tag: swpcTag(row.t),
      source,
      active,
      bt: +Math.hypot(row.by, row.bz).toFixed(2),
      by_gsm: row.by,
      bz_gsm: row.bz,
    },
    wind: {
      time_tag: swpcTag(row.t),
      source,
      active,
      proton_speed: row.v,
      proton_density: row.n,
    },
  };
}

function indexRows(rows: RawRow[]): IndexedRows {
  const sorted = rows
    .map((row) => ({ row, t: parseSwpcTag(row.time_tag) }))
    .sort((a, b) => a.t - b.t);
  return { rows: sorted.map((x) => x.row), times: sorted.map((x) => x.t) };
}

function lowerBound(times: number[], value: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(times: number[], value: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sliceRows(indexed: IndexedRows, fromMs: number, toMs: number): RawRow[] {
  const lo = lowerBound(indexed.times, fromMs);
  const hi = upperBound(indexed.times, toMs);
  return indexed.rows.slice(lo, hi);
}

function round(value: number, digits = 4): number {
  if (!Number.isFinite(value)) return NaN;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

interface SnapshotStatus {
  t: number;
  source: LiveSourceId | null;
  hasProbability: boolean;
  probability: number | null;
  contiguousBins: number;
}

interface ScenarioResult {
  id: string;
  gapMinutes: number;
  gapStart: string | null;
  gapEnd: string | null;
  aceStartRows: number;
  solar1Rows: number;
  contaminantRows: number;
  byFillMinutes: Record<
    string,
    {
      snapshots: number;
      sourceSolar1: number;
      sourceAce: number;
      sourceNone: number;
      probabilityAvailable: number;
      probabilityAvailableFraction: number;
      switchAt: string | null;
      probabilityAfterSwitch: number;
      recoveryMinutes: number | null;
      referenceSourceMismatch: number;
      probabilityAvailabilityMismatch: number;
      probabilityMaxAbsDiff: number;
      featureMaxAbsDiff: number;
      contiguousMismatch: number;
      windmiSamples: number;
      windmiNullMismatch: number;
      windmiAlMaxAbsDiffNt: number;
      ovalUsedAlMaxAbsDiffNt: number;
      ovalEarthTimeMismatch: number;
    }
  >;
}

function maxAbsDiff(a: number[], b: number[]): number {
  if (a.length !== b.length) return Number.POSITIVE_INFINITY;
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

function scenarioRawRows(
  master: AceRow[],
  solarStopMs: number,
  aceStartMs: number,
  gapStartMs: number | null,
  gapEndMs: number | null,
): { solarMag: RawRow[]; solarWind: RawRow[]; aceMag: RawRow[]; aceWind: RawRow[] } {
  const solarMag: RawRow[] = [];
  const solarWind: RawRow[] = [];
  const aceMag: RawRow[] = [];
  const aceWind: RawRow[] = [];
  for (const row of master) {
    if (row.t <= solarStopMs) {
      const pair = swpcPair(row, "SOLAR1", true);
      solarMag.push(pair.mag);
      solarWind.push(pair.wind);
    }
    if (row.t >= aceStartMs) {
      const inGap =
        gapStartMs !== null && gapEndMs !== null && row.t >= gapStartMs && row.t < gapEndMs;
      if (!inGap) {
        const pair = swpcPair(row, "ACE", true);
        aceMag.push(pair.mag);
        aceWind.push(pair.wind);
      }
    }
  }
  return { solarMag, solarWind, aceMag, aceWind };
}

function contaminantRows(simStartMs: number, simEndMs: number): {
  mag: RawRow[];
  wind: RawRow[];
  total: number;
} {
  const mag: RawRow[] = [];
  const wind: RawRow[] = [];
  const extreme = (source: string, active: boolean, t: number, k: number) => {
    mag.push({
      time_tag: swpcTag(t),
      source,
      active,
      bt: 900,
      by_gsm: 800 + k,
      bz_gsm: -800 - k,
    });
    wind.push({
      time_tag: swpcTag(t),
      source,
      active,
      proton_speed: 5000 + k,
      proton_density: 900,
    });
  };
  for (let t = simStartMs; t <= simEndMs; t += STEP_MS) {
    extreme("IMAP", true, t, 1);
    extreme("DSCOVR", true, t, 2);
    extreme("OTHER", true, t, 3);
    extreme("SOLAR1", false, t, 4);
    extreme("ACE", false, t, 5);
  }
  return { mag, wind, total: mag.length + wind.length };
}

function cleanRowsOfSource(
  solar: { solarMag: RawRow[]; solarWind: RawRow[] },
  ace: { aceMag: RawRow[]; aceWind: RawRow[] },
  source: LiveSourceId | null,
): { mag: IndexedRows; wind: IndexedRows } {
  if (source === "SOLAR1") {
    return { mag: indexRows(solar.solarMag), wind: indexRows(solar.solarWind) };
  }
  if (source === "ACE") {
    return { mag: indexRows(ace.aceMag), wind: indexRows(ace.aceWind) };
  }
  return { mag: indexRows([]), wind: indexRows([]) };
}

interface SyntheticParityResult {
  kind: string;
  seriesLengthNew: number;
  seriesLengthLegacy: number;
  displayBinsCount: number;
  displayBinMaxAbsDiff: number;
  probabilityAvailableBoth: boolean;
  featureMaxAbsDiff: number;
  probabilityMaxAbsDiff: number;
  windmiAlMaxAbsDiffNt: number;
  ovalUsedAlMaxAbsDiffNt: number;
  ovalEarthTimeEqual: boolean;
  currentEqual: boolean;
  legacyWarnings: string[];
  newWarnings: string[];
}

function runParityCheck(): SyntheticParityResult {
  const base = Date.UTC(2025, 5, 1, 0, 0, 0); // before the locked test window
  const hours = 49;
  const count = hours * 12 + 1;
  const mag: RawRow[] = [];
  const wind: RawRow[] = [];
  for (let i = 0; i < count; i++) {
    const t = base + i * STEP_MS;
    const by = 1.5 + 1.2 * Math.sin(i / 7);
    const bz = -4 + 3 * Math.cos(i / 5);
    const v = 380 + 30 * Math.sin(i / 11);
    const n = 5 + 1.5 * Math.cos(i / 9);
    mag.push({
      time_tag: swpcTag(t),
      source: "SOLAR1",
      active: true,
      bt: +Math.hypot(by, bz).toFixed(2),
      by_gsm: by,
      bz_gsm: bz,
    });
    wind.push({
      time_tag: swpcTag(t),
      source: "SOLAR1",
      active: true,
      proton_speed: v,
      proton_density: n,
    });
  }
  const nowMs = base + (count - 1) * STEP_MS + MIN;
  const legacy = runLegacyLivePipeline(mag, wind);
  const current = buildLiveSourceForecast(mag, wind, { nowMs });
  const series = buildLiveSourceSeries(mag, wind, { nowMs });
  const bins = legacy.bins;
  const sameLength = bins.length === series.displayBins.length;
  let displayBinMaxAbsDiff = Number.POSITIVE_INFINITY;
  if (sameLength) {
    displayBinMaxAbsDiff = 0;
    for (let i = 0; i < bins.length; i++) {
      displayBinMaxAbsDiff = Math.max(
        displayBinMaxAbsDiff,
        Math.abs(bins[i].t - series.displayBins[i].t),
        Math.abs(bins[i].by - series.displayBins[i].by),
        Math.abs(bins[i].bz - series.displayBins[i].bz),
        Math.abs(bins[i].v - series.displayBins[i].v),
        Math.abs(bins[i].n - series.displayBins[i].n),
      );
    }
  }
  const featureMaxAbsDiff =
    current.probability && legacy.probability
      ? maxAbsDiff(
          current.probability.features.map((f) => f.raw),
          legacy.probability.features.map((f) => f.raw),
        )
      : Number.POSITIVE_INFINITY;
  const probabilityMaxAbsDiff =
    current.probability && legacy.probability
      ? Math.abs(current.probability.probability - legacy.probability.probability)
      : Number.POSITIVE_INFINITY;
  const windmiAlMaxAbsDiffNt =
    current.windmi && legacy.windmi
      ? Math.max(
          Math.abs(current.windmi.alNow - legacy.windmi.alNow),
          maxAbsDiff(current.windmi.al, legacy.windmi.al),
        )
      : Number.POSITIVE_INFINITY;
  const ovalUsedAlMaxAbsDiffNt =
    current.oval && legacy.oval
      ? Math.max(
          Math.abs(current.oval.usedAl - legacy.oval.usedAl),
          Math.abs(current.oval.inputAl - legacy.oval.inputAl),
        )
      : Number.POSITIVE_INFINITY;
  return {
    kind: "synthetische vollständige Einzelquelle (SOLAR1, 49 h im 5-Minuten-Raster, vor dem Testfenster)",
    seriesLengthNew: current.seriesLength,
    seriesLengthLegacy: legacy.seriesLength,
    displayBinsCount: series.displayBins.length,
    displayBinMaxAbsDiff,
    probabilityAvailableBoth: current.probability !== null && legacy.probability !== null,
    featureMaxAbsDiff,
    probabilityMaxAbsDiff,
    windmiAlMaxAbsDiffNt,
    ovalUsedAlMaxAbsDiffNt,
    ovalEarthTimeEqual:
      !!current.oval && !!legacy.oval && current.oval.earthTime === legacy.oval.earthTime,
    currentEqual: JSON.stringify(current.current) === JSON.stringify(legacy.current),
    legacyWarnings: legacy.warnings,
    newWarnings: current.warnings,
  };
}

interface RealStatus {
  t: number;
  source: LiveSourceId | null;
  hasProbability: boolean;
  probability: number | null;
  contiguousBins: number;
  binMs: number;
  delayMinutes: number | null;
}

interface SwitchInfo {
  at: number;
  from: LiveSourceId;
  to: LiveSourceId;
  recoveryMinutes: number | null;
}

interface RealFillMetrics {
  snapshots: number;
  sourceSolar1: number;
  sourceAce: number;
  sourceNone: number;
  probabilityAvailable: number;
  probabilityAvailableFraction: number;
  switches: Array<{
    at: string;
    from: LiveSourceId;
    to: LiveSourceId;
    recoveryMinutes: number | null;
  }>;
  referenceSourceMismatch: number;
  probabilityAvailabilityMismatch: number;
  probabilityMaxAbsDiff: number;
  featureMaxAbsDiff: number;
  contiguousMismatch: number;
}

interface SkillSample {
  tEarth: number;
  p: number;
  y: number;
  source: LiveSourceId;
  phase: number;
}

function inAnyWindow(t: number, windows: Array<[number, number]>): boolean {
  return windows.some(([start, end]) => t >= start && t <= end);
}

function windowsToIso(windows: Array<[number, number]>): Array<[string, string]> {
  return windows.map(([start, end]) => [new Date(start).toISOString(), new Date(end).toISOString()]);
}

function roundOrNull(value: number | null | undefined, digits = 4): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function aucOf(samples: SkillSample[]): number | null {
  if (samples.length === 0) return null;
  const pairs = samples.map((s) => ({ score: s.p, y: s.y })).sort((a, b) => a.score - b.score);
  let rankSum = 0;
  let i = 0;
  let pos = 0;
  let neg = 0;
  while (i < pairs.length) {
    let j = i;
    while (j < pairs.length && pairs[j].score === pairs[i].score) j++;
    const avgRank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) {
      if (pairs[k].y === 1) {
        rankSum += avgRank;
        pos++;
      } else neg++;
    }
    i = j;
  }
  if (pos === 0 || neg === 0) return null;
  return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

function thresholdMetricsFor(samples: SkillSample[], threshold: number) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const s of samples) {
    const alert = s.p >= threshold;
    if (s.y === 1) {
      if (alert) tp++;
      else fn++;
    } else if (alert) fp++;
    else tn++;
  }
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : null;
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  return {
    threshold,
    tp,
    fp,
    tn,
    fn,
    tpr: roundOrNull(recall),
    fpr: roundOrNull(fpr),
    precision: roundOrNull(precision),
    tss: recall !== null && fpr !== null ? roundOrNull(recall - fpr) : null,
  };
}

function skillMetrics(samples: SkillSample[]) {
  const n = samples.length;
  const positives = samples.reduce((sum, s) => sum + s.y, 0);
  const meanP = n > 0 ? samples.reduce((sum, s) => sum + s.p, 0) / n : Number.NaN;
  const maxP = n > 0 ? samples.reduce((max, s) => Math.max(max, s.p), -Infinity) : Number.NaN;
  const baseRate = n > 0 ? positives / n : Number.NaN;
  const brier = n > 0 ? samples.reduce((sum, s) => sum + (s.p - s.y) ** 2, 0) / n : Number.NaN;
  const brierRef = Number.isFinite(baseRate) ? baseRate * (1 - baseRate) : Number.NaN;
  const brierSkillScore = Number.isFinite(brier) && brierRef > 0 ? 1 - brier / brierRef : Number.NaN;
  return {
    n,
    positives,
    baseRate: roundOrNull(baseRate),
    meanP: roundOrNull(meanP),
    maxP: roundOrNull(maxP),
    auc: roundOrNull(aucOf(samples)),
    brier: roundOrNull(brier),
    brierSkillScore: roundOrNull(brierSkillScore),
    atPrimaryThreshold: thresholdMetricsFor(samples, PRIMARY_THRESHOLD),
    thresholds: THRESHOLDS.map((threshold) => thresholdMetricsFor(samples, threshold)),
  };
}

interface EventSourceStats {
  evaluableOnsets: number;
  hits: number;
  misses: number;
  hitRate: number | null;
}

function eventStatsFor(samples: SkillSample[], onsets: number[], threshold: number) {
  const bySource: Record<LiveSourceId, EventSourceStats> = {
    SOLAR1: { evaluableOnsets: 0, hits: 0, misses: 0, hitRate: null },
    ACE: { evaluableOnsets: 0, hits: 0, misses: 0, hitRate: null },
  };
  if (samples.length === 0) {
    return {
      threshold,
      evaluableOnsets: 0,
      hits: 0,
      misses: 0,
      hitRate: null,
      onsetsWithoutProbability: 0,
      bySource,
    };
  }
  const sorted = samples.slice().sort((a, b) => a.tEarth - b.tEarth);
  const firstT = sorted[0].tEarth;
  const lastT = sorted[sorted.length - 1].tEarth;
  const evalOnsets = onsets.filter((t) => t >= firstT + HORIZON_MS && t <= lastT + HORIZON_MS);
  let hits = 0;
  let onsetsWithoutProbability = 0;
  for (const onset of evalOnsets) {
    const window = sorted.filter((s) => s.tEarth >= onset - HORIZON_MS && s.tEarth < onset);
    if (window.length === 0) {
      onsetsWithoutProbability++;
      continue;
    }
    const hit = window.some((s) => s.p >= threshold);
    if (hit) hits++;
    const sources = new Set(window.map((s) => s.source));
    if (sources.size === 1) {
      const source = [...sources][0];
      const entry = bySource[source];
      entry.evaluableOnsets++;
      if (hit) entry.hits++;
      else entry.misses++;
    }
  }
  for (const key of Object.keys(bySource) as LiveSourceId[]) {
    const entry = bySource[key];
    entry.hitRate = entry.evaluableOnsets > 0 ? roundOrNull(entry.hits / entry.evaluableOnsets) : null;
  }
  return {
    threshold,
    evaluableOnsets: evalOnsets.length,
    hits,
    misses: evalOnsets.length - hits,
    hitRate: evalOnsets.length > 0 ? roundOrNull(hits / evalOnsets.length) : null,
    onsetsWithoutProbability,
    bySource,
  };
}

function realScenarioRawRows(
  solar1Rows: Solar1Row[],
  aceRows: AceRow[],
  startMs: number,
  endExclusiveMs: number,
  solar1Windows: Array<[number, number]>,
  aceWindows: Array<[number, number]>,
): { solarMag: RawRow[]; solarWind: RawRow[]; aceMag: RawRow[]; aceWind: RawRow[] } {
  const solarMag: RawRow[] = [];
  const solarWind: RawRow[] = [];
  const aceMag: RawRow[] = [];
  const aceWind: RawRow[] = [];
  for (const row of solar1Rows) {
    if (row.t < startMs || row.t >= endExclusiveMs) continue;
    const active = inAnyWindow(row.t, solar1Windows);
    const pair = swpcPair(row, "SOLAR1", active);
    solarMag.push(pair.mag);
    solarWind.push(pair.wind);
  }
  for (const row of aceRows) {
    if (row.t < startMs || row.t >= endExclusiveMs) continue;
    const active = inAnyWindow(row.t, aceWindows);
    const pair = swpcPair(row, "ACE", active);
    aceMag.push(pair.mag);
    aceWind.push(pair.wind);
  }
  return { solarMag, solarWind, aceMag, aceWind };
}

function cleanActiveSource(
  mag: RawRow[],
  wind: RawRow[],
): { mag: IndexedRows; wind: IndexedRows } {
  return {
    mag: indexRows(mag.filter((row) => row.active === true)),
    wind: indexRows(wind.filter((row) => row.active === true)),
  };
}

function runRealSourceSwitch(
  solar1Rows: Solar1Row[],
  aceRows: AceRow[],
  startMs: number,
  days: number,
  alValues: Map<number, number>,
  alOnsets: number[],
) {
  const endExclusiveMs = startMs + days * DAY_MS;
  const lastSnapshotMs = endExclusiveMs - STEP_MS;
  const day2 = startMs + DAY_MS;
  const day4 = startMs + 3 * DAY_MS;
  const solar1Windows: Array<[number, number]> = [
    [startMs, day2],
    [day2 + 22 * HOUR_MS, day4],
  ];
  const aceWindows: Array<[number, number]> = [
    [day2 - 2 * HOUR_MS, day2 + 22 * HOUR_MS],
    [day4 - 2 * HOUR_MS, endExclusiveMs],
  ];

  const contaminants = contaminantRows(startMs, lastSnapshotMs);
  const raw = realScenarioRawRows(
    solar1Rows,
    aceRows,
    startMs,
    endExclusiveMs,
    solar1Windows,
    aceWindows,
  );
  const fullMag = indexRows([...raw.solarMag, ...raw.aceMag, ...contaminants.mag]);
  const fullWind = indexRows([...raw.solarWind, ...raw.aceWind, ...contaminants.wind]);
  const cleanSolar = cleanActiveSource(raw.solarMag, raw.solarWind);
  const cleanAce = cleanActiveSource(raw.aceMag, raw.aceWind);

  const snapshotTimes: number[] = [];
  for (let t = startMs; t < endExclusiveMs; t += STEP_MS) snapshotTimes.push(t);

  const byFillMinutes: Record<string, RealFillMetrics> = {};
  const statusesByFill = new Map<number, RealStatus[]>();
  let switches30: SwitchInfo[] = [];

  for (const fillMinutes of GAP_FILL_MINUTES) {
    const statuses: RealStatus[] = [];
    let sourceMismatch = 0;
    let availabilityMismatch = 0;
    let probabilityMaxAbsDiff = 0;
    let featureMaxAbsDiff = 0;
    let contiguousMismatch = 0;
    for (const snapshotMs of snapshotTimes) {
      const fromMs = snapshotMs - SCAN_WINDOW_MS;
      const full = buildLiveSourceForecast(
        sliceRows(fullMag, fromMs, snapshotMs),
        sliceRows(fullWind, fromMs, snapshotMs),
        { nowMs: snapshotMs, maxGapFillMinutes: fillMinutes, computeWindmi: false },
      );
      const clean =
        full.source.id === "SOLAR1"
          ? cleanSolar
          : full.source.id === "ACE"
            ? cleanAce
            : { mag: indexRows([]), wind: indexRows([]) };
      const ref = buildLiveSourceForecast(
        sliceRows(clean.mag, fromMs, snapshotMs),
        sliceRows(clean.wind, fromMs, snapshotMs),
        { nowMs: snapshotMs, maxGapFillMinutes: fillMinutes, computeWindmi: false },
      );
      if (full.source.id !== ref.source.id) sourceMismatch++;
      if ((full.probability === null) !== (ref.probability === null)) availabilityMismatch++;
      if (full.contiguousBins !== ref.contiguousBins) contiguousMismatch++;
      if (full.probability && ref.probability) {
        probabilityMaxAbsDiff = Math.max(
          probabilityMaxAbsDiff,
          Math.abs(full.probability.probability - ref.probability.probability),
        );
        featureMaxAbsDiff = Math.max(
          featureMaxAbsDiff,
          maxAbsDiff(
            full.probability.features.map((f) => f.raw),
            ref.probability.features.map((f) => f.raw),
          ),
        );
      }
      statuses.push({
        t: snapshotMs,
        source: full.source.id,
        hasProbability: full.probability !== null,
        probability: full.probability?.probability ?? null,
        contiguousBins: full.contiguousBins,
        binMs: full.current ? Date.parse(full.current.time) : Number.NaN,
        delayMinutes: full.delayMinutes,
      });
    }

    const rawSwitches: SwitchInfo[] = [];
    for (let i = 1; i < statuses.length; i++) {
      const from = statuses[i - 1].source;
      const to = statuses[i].source;
      if (from === null || to === null || from === to) continue;
      let recoveryMinutes: number | null = null;
      for (let j = i; j < statuses.length && statuses[j].source === to; j++) {
        if (statuses[j].hasProbability) {
          recoveryMinutes = +((statuses[j].t - statuses[i].t) / MIN).toFixed(1);
          break;
        }
      }
      rawSwitches.push({ at: statuses[i].t, from, to, recoveryMinutes });
    }

    const probabilityAvailable = statuses.filter((s) => s.hasProbability).length;
    byFillMinutes[String(fillMinutes)] = {
      snapshots: statuses.length,
      sourceSolar1: statuses.filter((s) => s.source === "SOLAR1").length,
      sourceAce: statuses.filter((s) => s.source === "ACE").length,
      sourceNone: statuses.filter((s) => s.source === null).length,
      probabilityAvailable,
      probabilityAvailableFraction: round(probabilityAvailable / statuses.length),
      switches: rawSwitches.map((sw) => ({
        at: new Date(sw.at).toISOString(),
        from: sw.from,
        to: sw.to,
        recoveryMinutes: sw.recoveryMinutes,
      })),
      referenceSourceMismatch: sourceMismatch,
      probabilityAvailabilityMismatch: availabilityMismatch,
      probabilityMaxAbsDiff,
      featureMaxAbsDiff,
      contiguousMismatch,
    };
    statusesByFill.set(fillMinutes, statuses);
    if (fillMinutes === 30) switches30 = rawSwitches;
  }

  const statuses30 = statusesByFill.get(30);
  if (!statuses30) throw new Error("Füllgrenze 30 min fehlt im Echt-Szenario.");
  const switchTimes = switches30.map((sw) => sw.at);
  const phaseOf = (t: number): number => switchTimes.reduce((count, swAt) => count + (t >= swAt ? 1 : 0), 0);

  const snapshotsWithProbability = statuses30.filter((s) => s.hasProbability).length;
  let droppedNoAlCoverage = 0;
  const samples: SkillSample[] = [];
  for (const s of statuses30) {
    if (
      !s.hasProbability ||
      s.probability === null ||
      s.source === null ||
      !Number.isFinite(s.binMs) ||
      s.delayMinutes === null
    ) {
      continue;
    }
    const tEarth = Math.round((s.binMs + s.delayMinutes * MINUTE_MS) / MINUTE_MS) * MINUTE_MS;
    if (!alCovers(alValues, tEarth)) {
      droppedNoAlCoverage++;
      continue;
    }
    const y = alOnsets.some((onset) => onset > tEarth && onset <= tEarth + HORIZON_MS) ? 1 : 0;
    samples.push({ tEarth, p: s.probability, y, source: s.source, phase: phaseOf(s.t) });
  }

  const phases: unknown[] = [];
  for (let k = 0; k <= switchTimes.length; k++) {
    const phaseStart = k === 0 ? startMs : switchTimes[k - 1];
    const phaseEnd = k < switchTimes.length ? switchTimes[k] : endExclusiveMs;
    const inPhase = statuses30.filter((s) => s.t >= phaseStart && s.t < phaseEnd);
    const phaseSource = k === 0 ? (statuses30[0]?.source ?? null) : switches30[k - 1].to;
    const phaseProbability = inPhase.filter((s) => s.hasProbability).length;
    const phaseSamples = samples.filter((s) => s.phase === k);
    phases.push({
      index: k,
      source: phaseSource,
      label:
        phaseSource === "SOLAR1"
          ? "SOLAR-1 primär"
          : phaseSource === "ACE"
            ? "ACE-Backup"
            : "keine zulässige Quelle",
      start: new Date(phaseStart).toISOString(),
      endExclusive: new Date(phaseEnd).toISOString(),
      snapshots: inPhase.length,
      probabilityAvailable: phaseProbability,
      probabilityAvailableFraction: round(phaseProbability / Math.max(1, inPhase.length)),
      recoveryMinutes: k === 0 ? null : switches30[k - 1].recoveryMinutes,
      evaluatedSnapshots: phaseSamples.length,
      skill: {
        ...skillMetrics(phaseSamples),
        events: eventStatsFor(phaseSamples, alOnsets, PRIMARY_THRESHOLD),
      },
    });
  }

  const bySource = {
    SOLAR1: skillMetrics(samples.filter((s) => s.source === "SOLAR1")),
    ACE: skillMetrics(samples.filter((s) => s.source === "ACE")),
  };
  const overall = {
    ...skillMetrics(samples),
    events: eventStatsFor(samples, alOnsets, PRIMARY_THRESHOLD),
  };

  const sampleSet = new Set<number>();
  for (let t = startMs; t < endExclusiveMs; t += 3 * HOUR_MS) sampleSet.add(t);
  for (const sw of switches30) sampleSet.add(sw.at);
  const sampleTimes = [...sampleSet]
    .filter((t) => t >= startMs && t < endExclusiveMs && (t - startMs) % STEP_MS === 0)
    .sort((a, b) => a - b);
  let windmiNullMismatch = 0;
  let windmiAlMaxAbsDiffNt = 0;
  let ovalNullMismatch = 0;
  let ovalUsedAlMaxAbsDiffNt = 0;
  let ovalEarthTimeMismatch = 0;
  for (const snapshotMs of sampleTimes) {
    const fromMs = snapshotMs - 48 * HOUR_MS;
    const full = buildLiveSourceForecast(
      sliceRows(fullMag, fromMs, snapshotMs),
      sliceRows(fullWind, fromMs, snapshotMs),
      { nowMs: snapshotMs, maxGapFillMinutes: 30, computeWindmi: true },
    );
    const clean =
      full.source.id === "SOLAR1"
        ? cleanSolar
        : full.source.id === "ACE"
          ? cleanAce
          : { mag: indexRows([]), wind: indexRows([]) };
    const ref = buildLiveSourceForecast(
      sliceRows(clean.mag, fromMs, snapshotMs),
      sliceRows(clean.wind, fromMs, snapshotMs),
      { nowMs: snapshotMs, maxGapFillMinutes: 30, computeWindmi: true },
    );
    if ((full.windmi === null) !== (ref.windmi === null)) windmiNullMismatch++;
    if (full.windmi && ref.windmi) {
      windmiAlMaxAbsDiffNt = Math.max(
        windmiAlMaxAbsDiffNt,
        Math.abs(full.windmi.alNow - ref.windmi.alNow),
        maxAbsDiff(full.windmi.al, ref.windmi.al),
      );
    }
    if ((full.oval === null) !== (ref.oval === null)) ovalNullMismatch++;
    else if (full.oval && ref.oval) {
      ovalUsedAlMaxAbsDiffNt = Math.max(
        ovalUsedAlMaxAbsDiffNt,
        Math.abs(full.oval.usedAl - ref.oval.usedAl),
        Math.abs(full.oval.inputAl - ref.oval.inputAl),
      );
      if (full.oval.earthTime !== ref.oval.earthTime) ovalEarthTimeMismatch++;
    }
  }

  return {
    description:
      "Echtes Zwei-Quellen-Szenario: SOLAR-1 (NCEI MAG L3 + SWiPS L2) und ACE (1-min-Archiv) mit echten Zeilen und definierten Aktivfenstern; Quellenwechsel SOLAR-1 -> ACE -> SOLAR-1 -> ACE.",
    snapshots: snapshotTimes.length,
    snapshotStepMinutes: 5,
    fillMinutesForSkill: 30,
    sourcePolicy:
      "Nur aktive SOLAR1/ACE-Zeilen; DSCOVR, IMAP, unbekannte und inaktive Zeilen mit Extremwerten werden verworfen; Quellen werden nie gemischt; SOLAR1 primär bis 15 min älter als ACE, sonst ACE-Backup; Wahrscheinlichkeit braucht 49 durchgehende gültige 5-Minuten-Bins und max. 15 min Datenalter.",
    activeWindows: {
      solar1: windowsToIso(solar1Windows),
      ace: windowsToIso(aceWindows),
    },
    inputRows: {
      solar1: solar1Rows.length,
      ace: aceRows.length,
      contaminants: contaminants.total,
    },
    byFillMinutes,
    windmiOvalParity: {
      fillMinutes: 30,
      samples: sampleTimes.length,
      windmiNullMismatch,
      windmiAlMaxAbsDiffNt,
      ovalNullMismatch,
      ovalUsedAlMaxAbsDiffNt,
      ovalEarthTimeMismatch,
    },
    skill: {
      fillMinutes: 30,
      horizonMinutes: 60,
      referenceTime:
        "Erdezeit = neuester 5-Minuten-Bin + Laufzeit delayMinutes, auf volle Minute gerundet",
      label: "AL-Onsets nach Newell & Gjerloev (2011) auf 1-min-AL (WDC Kyoto min_ae, vorläufig)",
      snapshotsWithProbability,
      evaluatedSnapshots: samples.length,
      droppedNoAlCoverage,
      onsetsTotal: alOnsets.length,
      overall,
      bySource,
      phases,
    },
  };
}

async function main(): Promise<void> {
  const startArg = arg("start", "2026-10-23");
  const days = Number(arg("days", "4"));
  const cacheDir = arg("cache", "/tmp/live-source-ace-cache");
  const solar1CacheDir = arg("solar1-cache", "/tmp/live-source-solar1-cache");
  const outPath = arg("out", "public/data/validation-live-source.json");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startArg)) throw new Error(`Ungültiges Startdatum: ${startArg}`);
  const startMs = Date.parse(`${startArg}T00:00:00Z`);
  if (!Number.isFinite(startMs)) throw new Error(`Ungültiges Startdatum: ${startArg}`);
  if (!Number.isFinite(days) || !Number.isInteger(days) || days < 1) {
    throw new Error(`Ungültige Tageszahl: ${days}`);
  }
  const endExclusiveMs = startMs + days * DAY_MS;
  assertBeforeTestWindow(startMs, "Startdatum");
  if (endExclusiveMs > TEST_WINDOW_START_MS) {
    assertBeforeTestWindow(endExclusiveMs, "Enddatum (exklusiv)");
  }
  if (days < 4) {
    throw new Error("Es werden mindestens 4 Tage für das Echt-Szenario und die Simulation benötigt.");
  }

  const master: AceRow[] = [];
  const daysMs: number[] = [];
  for (let day = 0; day < days; day++) {
    const dayMs = startMs + day * DAY_MS;
    daysMs.push(dayMs);
    assertBeforeTestWindow(dayMs, "ACE-Tag");
    const { mag, sw } = await loadDay(dayMs, cacheDir);
    master.push(...parseAceDay(mag, sw, dayMs));
  }
  master.sort((a, b) => a.t - b.t);
  if (master.length === 0) throw new Error("Keine gemeinsamen ACE-MAG/SWEPAM-Minuten geladen.");

  const solar1 = await loadSolar1(daysMs, solar1CacheDir);
  if (solar1.rows.length === 0) throw new Error("Keine gemeinsamen SOLAR-1-MAG/SWiPS-Minuten geladen.");
  const al = await loadAlLabels(startMs, endExclusiveMs, solar1CacheDir);
  if (al.minutes === 0) throw new Error("Keine AL-Minuten von WDC Kyoto geladen.");
  const alOnsets = findAlOnsets(al.values, startMs, endExclusiveMs);

  const simStartMs = startMs + WARMUP_HOURS * HOUR_MS;
  const simEndMs = simStartMs + SIMULATION_HOURS * HOUR_MS;
  if (simEndMs >= TEST_WINDOW_START_MS) {
    throw new Error("Simulationsfenster reicht in das gesperrte Testfenster.");
  }
  if (simEndMs > endExclusiveMs) throw new Error("Zu wenige Tage für die Simulation geladen.");
  const solarStopMs = simStartMs + 12 * HOUR_MS;
  const aceStartMs = solarStopMs - 2 * HOUR_MS;
  const snapshotTimes: number[] = [];
  for (let t = simStartMs; t <= simEndMs; t += STEP_MS) snapshotTimes.push(t);

  const scenarios = [
    { id: "handover_clean", gapMinutes: 0, gapStartMs: null as number | null, gapEndMs: null as number | null },
    {
      id: "handover_gap10",
      gapMinutes: 10,
      gapStartMs: solarStopMs - 35 * MIN,
      gapEndMs: solarStopMs - 25 * MIN,
    },
    {
      id: "handover_gap20",
      gapMinutes: 20,
      gapStartMs: solarStopMs - 35 * MIN,
      gapEndMs: solarStopMs - 15 * MIN,
    },
    {
      id: "handover_gap40",
      gapMinutes: 40,
      gapStartMs: solarStopMs - 55 * MIN,
      gapEndMs: solarStopMs - 15 * MIN,
    },
  ];

  const contaminants = contaminantRows(simStartMs, simEndMs);
  const scenarioResults: ScenarioResult[] = [];

  for (const scenario of scenarios) {
    const raw = scenarioRawRows(
      master,
      solarStopMs,
      aceStartMs,
      scenario.gapStartMs,
      scenario.gapEndMs,
    );
    const fullMag = indexRows([...raw.solarMag, ...raw.aceMag, ...contaminants.mag]);
    const fullWind = indexRows([...raw.solarWind, ...raw.aceWind, ...contaminants.wind]);
    const cleanSolar = cleanRowsOfSource(raw, raw, "SOLAR1");
    const cleanAce = cleanRowsOfSource(raw, raw, "ACE");

    const scanByFill = new Map<number, SnapshotStatus[]>();
    const metricsByFill: ScenarioResult["byFillMinutes"] = {};

    for (const fillMinutes of GAP_FILL_MINUTES) {
      const statuses: SnapshotStatus[] = [];
      let sourceMismatch = 0;
      let availabilityMismatch = 0;
      let probabilityMaxAbsDiff = 0;
      let featureMaxAbsDiff = 0;
      let contiguousMismatch = 0;

      for (const snapshotMs of snapshotTimes) {
        const fromMs = snapshotMs - SCAN_WINDOW_MS;
        const magFull = sliceRows(fullMag, fromMs, snapshotMs);
        const windFull = sliceRows(fullWind, fromMs, snapshotMs);
        const full = buildLiveSourceForecast(magFull, windFull, {
          nowMs: snapshotMs,
          maxGapFillMinutes: fillMinutes,
          computeWindmi: false,
        });

        const clean = full.source.id === "SOLAR1" ? cleanSolar : full.source.id === "ACE" ? cleanAce : { mag: indexRows([]), wind: indexRows([]) };
        const ref = buildLiveSourceForecast(
          sliceRows(clean.mag, fromMs, snapshotMs),
          sliceRows(clean.wind, fromMs, snapshotMs),
          {
            nowMs: snapshotMs,
            maxGapFillMinutes: fillMinutes,
            computeWindmi: false,
          },
        );

        if (full.source.id !== ref.source.id) sourceMismatch++;
        if ((full.probability === null) !== (ref.probability === null)) availabilityMismatch++;
        if (full.contiguousBins !== ref.contiguousBins) contiguousMismatch++;
        if (full.probability && ref.probability) {
          probabilityMaxAbsDiff = Math.max(
            probabilityMaxAbsDiff,
            Math.abs(full.probability.probability - ref.probability.probability),
          );
          featureMaxAbsDiff = Math.max(
            featureMaxAbsDiff,
            maxAbsDiff(
              full.probability.features.map((f) => f.raw),
              ref.probability.features.map((f) => f.raw),
            ),
          );
        }
        statuses.push({
          t: snapshotMs,
          source: full.source.id,
          hasProbability: full.probability !== null,
          probability: full.probability?.probability ?? null,
          contiguousBins: full.contiguousBins,
        });
      }

      const switchIndex = statuses.findIndex((s) => s.source === "ACE");
      const switchMs = switchIndex >= 0 ? statuses[switchIndex].t : null;
      let recoveryMinutes: number | null = null;
      let probabilityAfterSwitch = 0;
      if (switchMs !== null) {
        for (let i = switchIndex; i < statuses.length; i++) {
          if (statuses[i].source !== "ACE") continue;
          if (!statuses[i].hasProbability) continue;
          probabilityAfterSwitch++;
          if (recoveryMinutes === null) {
            recoveryMinutes = +((statuses[i].t - switchMs) / MIN).toFixed(1);
          }
        }
      }

      // WINDMI and oval: compare at hourly samples plus solar stop and switch.
      const sampleSet = new Set<number>();
      for (let t = simStartMs; t <= simEndMs; t += HOUR_MS) sampleSet.add(t);
      sampleSet.add(solarStopMs);
      if (switchMs !== null) sampleSet.add(switchMs);
      const sampleTimes = [...sampleSet].filter((t) => t >= simStartMs && t <= simEndMs).sort((a, b) => a - b);
      let windmiNullMismatch = 0;
      let windmiAlMaxAbsDiffNt = 0;
      let ovalUsedAlMaxAbsDiffNt = 0;
      let ovalEarthTimeMismatch = 0;
      for (const snapshotMs of sampleTimes) {
        const fromMs = snapshotMs - 48 * HOUR_MS;
        const full = buildLiveSourceForecast(
          sliceRows(fullMag, fromMs, snapshotMs),
          sliceRows(fullWind, fromMs, snapshotMs),
          { nowMs: snapshotMs, maxGapFillMinutes: fillMinutes, computeWindmi: true },
        );
        const clean =
          full.source.id === "SOLAR1" ? cleanSolar : full.source.id === "ACE" ? cleanAce : { mag: indexRows([]), wind: indexRows([]) };
        const ref = buildLiveSourceForecast(
          sliceRows(clean.mag, fromMs, snapshotMs),
          sliceRows(clean.wind, fromMs, snapshotMs),
          { nowMs: snapshotMs, maxGapFillMinutes: fillMinutes, computeWindmi: true },
        );
        if ((full.windmi === null) !== (ref.windmi === null)) windmiNullMismatch++;
        if (full.windmi && ref.windmi) {
          windmiAlMaxAbsDiffNt = Math.max(
            windmiAlMaxAbsDiffNt,
            Math.abs(full.windmi.alNow - ref.windmi.alNow),
            maxAbsDiff(full.windmi.al, ref.windmi.al),
          );
        }
        if ((full.oval === null) !== (ref.oval === null)) {
          ovalEarthTimeMismatch++;
        } else if (full.oval && ref.oval) {
          ovalUsedAlMaxAbsDiffNt = Math.max(
            ovalUsedAlMaxAbsDiffNt,
            Math.abs(full.oval.usedAl - ref.oval.usedAl),
            Math.abs(full.oval.inputAl - ref.oval.inputAl),
          );
          if (full.oval.earthTime !== ref.oval.earthTime) ovalEarthTimeMismatch++;
        }
      }

      scanByFill.set(fillMinutes, statuses);
      metricsByFill[String(fillMinutes)] = {
        snapshots: statuses.length,
        sourceSolar1: statuses.filter((s) => s.source === "SOLAR1").length,
        sourceAce: statuses.filter((s) => s.source === "ACE").length,
        sourceNone: statuses.filter((s) => s.source === null).length,
        probabilityAvailable: statuses.filter((s) => s.hasProbability).length,
        probabilityAvailableFraction: round(
          statuses.filter((s) => s.hasProbability).length / statuses.length,
        ),
        switchAt: switchMs !== null ? new Date(switchMs).toISOString() : null,
        probabilityAfterSwitch,
        recoveryMinutes,
        referenceSourceMismatch: sourceMismatch,
        probabilityAvailabilityMismatch: availabilityMismatch,
        probabilityMaxAbsDiff,
        featureMaxAbsDiff,
        contiguousMismatch,
        windmiSamples: sampleTimes.length,
        windmiNullMismatch,
        windmiAlMaxAbsDiffNt,
        ovalUsedAlMaxAbsDiffNt,
        ovalEarthTimeMismatch,
      };
    }

    scenarioResults.push({
      id: scenario.id,
      gapMinutes: scenario.gapMinutes,
      gapStart: scenario.gapStartMs !== null ? new Date(scenario.gapStartMs).toISOString() : null,
      gapEnd: scenario.gapEndMs !== null ? new Date(scenario.gapEndMs).toISOString() : null,
      aceStartRows: raw.aceMag.length,
      solar1Rows: raw.solarMag.length,
      contaminantRows: contaminants.total,
      byFillMinutes: metricsByFill,
    });
  }

  const parity = runParityCheck();
  const realScenario = runRealSourceSwitch(solar1.rows, master, startMs, days, al.values, alOnsets);
  const report = {
    schema: "live-source-validation/2",
    generatedAt: new Date().toISOString(),
    model: { version: PROB_MODEL.version, changed: false },
    data: {
      source:
        "ACE 1-min archive (NOAA SWPC archive via NASA Solarsoft); SOLAR-1 1-min science files from NOAA NCEI; AL 1-min provisional from WDC Kyoto HAPI (min_ae)",
      ace: {
        source: "ACE 1-min real-time archive (NOAA SWPC archive via NASA Solarsoft); MAG + SWEPAM joined per minute",
        joinedMinutes: master.length,
      },
      solar1: {
        source:
          "NOAA NCEI SOLAR-1 science products: sci_mag-l3_solar1 (MAG L3, 1-min, GSM b_y/b_z) and sci_swips-l2_solar1 (SWiPS L2, 1-min, proton_v_gse/proton_n); NetCDF-4 parsed in-project",
        magMinutes: solar1.magMinutes,
        swipsValidMinutes: solar1.swipsValidMinutes,
        pairedMinutes: solar1.rows.length,
        pairing:
          "MAG und SWiPS nur innerhalb SOLAR-1; MAG-Minute gefloort, SWiPS-Sweep-Mitte auf volle Minute gerundet; Paarung gleiche Minute, sonst ±1 min; v = |proton_v_gse|, n = proton_n.",
      },
      labels: {
        source: "WDC Kyoto HAPI min_ae (1-min-AL, vorläufig)",
        definition: "AL-Onsets nach Newell & Gjerloev (2011), 30 min Sperrzeit",
        minutes: al.minutes,
        onsets: alOnsets.length,
      },
      start: new Date(startMs).toISOString(),
      endExclusive: new Date(endExclusiveMs).toISOString(),
      days,
      joinedMinutes: master.length,
      testWindow: {
        start: "2026-11-01T00:00:00Z",
        endExclusive: "2027-11-01T00:00:00Z",
        evaluated: false,
      },
    },
    simulation: {
      warmupHours: WARMUP_HOURS,
      hours: SIMULATION_HOURS,
      snapshotStepMinutes: 5,
      warmupStart: new Date(startMs).toISOString(),
      simulationStart: new Date(simStartMs).toISOString(),
      simulationEnd: new Date(simEndMs).toISOString(),
      solar1StopsAt: new Date(solarStopMs).toISOString(),
      aceStartsAt: new Date(aceStartMs).toISOString(),
      sourcePolicy:
        "Nur aktive SOLAR1/ACE-Zeilen; DSCOVR, IMAP, unbekannte und inaktive Zeilen mit Extremwerten werden verworfen; Quellen werden nie gemischt; SOLAR1 primär bis 15 min älter als ACE, sonst ACE-Backup; 15-min-Aktualitätsgrenze.",
      scenarios: scenarioResults,
    },
    gapFillComparison: {
      defaultMinutes: 30,
      comparedMinutes: [...GAP_FILL_MINUTES],
      note: "0/10/20/30 min maximale Vorwärtsfüllung; längere Lücken unterbrechen die Reihe; Wahrscheinlichkeit braucht 49 durchgehende gültige 5-Minuten-Bins bis zum neuesten Bin.",
    },
    realSourceSwitch: realScenario,
    parity,
    limitations: [
      "Die echte Quellenwechsel-Auswertung umfasst 4 Tage (23.–26.10.2026) mit 10 AL-Onsets; die Stichprobe ist klein, und der 25.10.2026 ist ruhig (keine Onsets).",
      "SOLAR-1 ist ein Forschungssatellit; verwendet werden Archivdaten von NCEI (MAG L3, SWiPS L2). Abdeckung und Betriebszustand im Echtbetrieb können abweichen.",
      "AL ist ein vorläufiger 1-min-Index (WDC Kyoto min_ae); Onsets nach Newell & Gjerloev (2011) mit 30 min Sperrzeit. Die Skill-Zahlen sind Momentaufnahmen auf dieser kurzen Stichprobe.",
      "Das synthetische ACE-Übergabeszenario (4 Fälle) und der Legacy-Paritätstest bleiben als Mechanikprüfung bestehen; der Prognose-Skill wird nur im echten Zwei-Quellen-Szenario gemessen.",
      "Die Referenz ist die saubere Einzelquelle mit demselben Algorithmus (keine Fremdquelle, keine Störzeilen); im echten Szenario werden DSCOVR-, IMAP-, unbekannte und inaktive Störzeilen mit Extremwerten zugesetzt und verworfen.",
      "Das Testfenster 2026-11-01 bis 2027-10-31 wurde nicht geladen und nicht ausgewertet; das Modell 3.0.0 (Gewichte, Features, Schwellen) blieb unverändert.",
    ],
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(`Geschrieben: ${outPath}`);
  console.log(
    `Daten: ${new Date(startMs).toISOString().slice(0, 10)} + ${days} Tage, ${master.length} gemeinsame ACE-Minuten (vor dem Testfenster).`,
  );
  for (const scenario of scenarioResults) {
    for (const minutes of GAP_FILL_MINUTES) {
      const m = scenario.byFillMinutes[String(minutes)];
      console.log(
        `${scenario.id} füllen=${minutes} min: verfügbar ${m.probabilityAvailable}/${m.snapshots} (${(m.probabilityAvailableFraction * 100).toFixed(1)} %), Wechsel ${m.switchAt ?? "–"}, Erholung ${m.recoveryMinutes ?? "–"} min, Δp ${m.probabilityMaxAbsDiff}, ΔFeature ${m.featureMaxAbsDiff}, ΔAL ${m.windmiAlMaxAbsDiffNt} nT`,
      );
    }
  }
  console.log(
    `Parität: Bins ${parity.displayBinsCount}, ΔFeature ${parity.featureMaxAbsDiff}, Δp ${parity.probabilityMaxAbsDiff}, ΔAL ${parity.windmiAlMaxAbsDiffNt} nT, ΔOval ${parity.ovalUsedAlMaxAbsDiffNt} nT`,
  );
  const real30 = realScenario.byFillMinutes["30"];
  console.log(
    `SOLAR-1 NCEI: ${solar1.magMinutes} MAG-Minuten, ${solar1.swipsValidMinutes} gültige SWiPS-Minuten, ${solar1.rows.length} gemeinsame Minuten; AL: ${al.minutes} Minuten, ${alOnsets.length} Onsets.`,
  );
  console.log(
    `Echt-Szenario (30 min Füllung): ${real30.probabilityAvailable}/${real30.snapshots} Wahrscheinlichkeiten; Wechsel: ${real30.switches.map((s) => `${s.from}->${s.to} @ ${s.at} (Erholung ${s.recoveryMinutes ?? "-"} min)`).join(", ")}; Abweichung zur sauberen Referenz: Quelle ${real30.referenceSourceMismatch}, Verfügbarkeit ${real30.probabilityAvailabilityMismatch}, Δp ${real30.probabilityMaxAbsDiff}, ΔFeature ${real30.featureMaxAbsDiff}, ΔWINDMI ${realScenario.windmiOvalParity.windmiAlMaxAbsDiffNt} nT, ΔOval ${realScenario.windmiOvalParity.ovalUsedAlMaxAbsDiffNt} nT`,
  );
  const skill = realScenario.skill;
  const describeSkill = (label: string, s: typeof skill.overall | typeof skill.bySource.SOLAR1 | typeof skill.bySource.ACE) =>
    `${label}: n=${s.n}, positiv=${s.positives}, Basisrate=${s.baseRate ?? "-"}, AUC=${s.auc ?? "-"}, Brier=${s.brier ?? "-"}, BSS=${s.brierSkillScore ?? "-"}, TPR@0.5=${s.atPrimaryThreshold.tpr ?? "-"}, FPR@0.5=${s.atPrimaryThreshold.fpr ?? "-"}, TSS@0.5=${s.atPrimaryThreshold.tss ?? "-"}`;
  console.log(describeSkill("Skill gesamt", skill.overall));
  console.log(describeSkill("Skill SOLAR-1 primär", skill.bySource.SOLAR1));
  console.log(describeSkill("Skill ACE-Backup", skill.bySource.ACE));
  console.log(
    `Ereignisse (Schwelle 0.5, 60 min vor Onset): ${skill.overall.events.hits}/${skill.overall.events.evaluableOnsets} Onsets mit Wahrscheinlichkeit >= 0.5; ohne Wahrscheinlichkeitsfenster: ${skill.overall.events.onsetsWithoutProbability}; Treffer SOLAR-1 ${skill.overall.events.bySource.SOLAR1.hits}/${skill.overall.events.bySource.SOLAR1.evaluableOnsets}, ACE ${skill.overall.events.bySource.ACE.hits}/${skill.overall.events.bySource.ACE.evaluableOnsets}.`,
  );
  for (const p of skill.phases as Array<{
    index: number;
    label: string;
    source: LiveSourceId | null;
    start: string;
    endExclusive: string;
    probabilityAvailable: number;
    snapshots: number;
    recoveryMinutes: number | null;
    evaluatedSnapshots: number;
    skill: {
      n: number;
      positives: number;
      auc: number | null;
      brierSkillScore: number | null;
      atPrimaryThreshold: { tss: number | null };
      events: { hits: number; evaluableOnsets: number; onsetsWithoutProbability: number };
    };
  }>) {
    console.log(
      `Phase ${p.index} (${p.label}, ${p.start}..${p.endExclusive}): Wahrscheinlichkeit ${p.probabilityAvailable}/${p.snapshots}, Erholung ${p.recoveryMinutes ?? "-"} min, n=${p.skill.n}, positiv=${p.skill.positives}, AUC=${p.skill.auc ?? "-"}, BSS=${p.skill.brierSkillScore ?? "-"}, TSS@0.5=${p.skill.atPrimaryThreshold.tss ?? "-"}, Ereignisse ${p.skill.events.hits}/${p.skill.events.evaluableOnsets}`,
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
