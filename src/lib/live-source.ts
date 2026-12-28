/**
 * Pure source selection and 5-minute pipeline for the main 60-minute model (3.0.0).
 *
 * Policy for the NOAA SWPC RTSW 1-minute payloads (`rtsw_mag_1m.json`,
 * `rtsw_wind_1m.json`), shared in substance with the onset tile:
 *   - SOLAR1 is primary. IMAP is the backup that fills SOLAR-1 gaps first;
 *     ACE is the last-resort backup. DSCOVR and unknown sources are counted and
 *     discarded;
 *   - SOLAR1 and ACE rows require `active === true`; SWPC marks all current IMAP
 *     rows inactive, so complete finite IMAP magnetometer/plasma pairs are used
 *     as the visible backup when SOLAR-1 has no usable pair in a bin;
 *   - magnetometer and plasma rows are matched only within the same source
 *     (same minute, else previous, else next minute);
 *   - each 5-minute bin uses exactly one source: SOLAR1 if present, else IMAP,
 *     else ACE. Sources are never mixed within a bin or chained within a field;
 *   - every IMAP/ACE-filled bin is marked in the series metadata and in the
 *     source label. Model 3.0.0 weights and features are unchanged.
 *
 * Time grid: a fixed UTC 5-minute grid keeps empty bins as gaps. Missing runs
 * of at most `maxGapFillMinutes` (default 30, compared with 0/10/20/30 in
 * validation) are filled forward with the previous valid bin; longer runs stay
 * empty and interrupt the series. The probability needs 49 consecutive valid
 * bins ending at the newest bin (4 h). A new observation older than 15 minutes
 * suppresses the probability ("SWPC-Daten veraltet"). Without a usable source
 * there is no statement.
 */
import {
  MIN_SERIES_LENGTH,
  PROB_MODEL,
  newellRate,
  predictOnsetProbability,
  type FiveMinutePoint,
  type ProbabilityResult,
} from "./probabilistic.ts";
import { predictAuroralOval, type AuroralOval } from "./auroral-oval.ts";
import {
  RE,
  detectOnsets5Min,
  simulateWindmi,
  type SolarWindSample,
} from "./windmi.ts";

export const LIVE_PRIMARY_SOURCE = "SOLAR1" as const;
export const LIVE_IMAP_SOURCE = "IMAP" as const;
export const LIVE_BACKUP_SOURCE = "ACE" as const;
export type LiveSourceId =
  | typeof LIVE_PRIMARY_SOURCE
  | typeof LIVE_IMAP_SOURCE
  | typeof LIVE_BACKUP_SOURCE;
export const LIVE_SOURCE_MAX_AGE_MINUTES = 15;
export const LIVE_GAP_FILL_DEFAULT_MINUTES = 30;
export const LIVE_STEP_MS = 5 * 60_000;
export const LIVE_HISTORY_HOURS = 48;
export const LIVE_DISPLAY_HOURS = 7;
export const LIVE_WINDMI_MIN_BINS = 12;
const MINUTE_MS = 60_000;
const ALLOWED_SOURCES = new Set<string>([LIVE_PRIMARY_SOURCE, LIVE_IMAP_SOURCE, LIVE_BACKUP_SOURCE]);
const FORBIDDEN_SOURCES = new Set<string>(["DSCOVR"]);
const WINDMI_HISTORY_MS = LIVE_HISTORY_HOURS * 3600 * 1000;
const DISPLAY_WINDOW_MS = LIVE_DISPLAY_HOURS * 3600 * 1000;

export interface LiveSourcePair {
  /** Observation time, UTC ms. */
  t: number;
  by: number;
  bz: number;
  v: number;
  n: number;
  /** Source that supplied this pair (one source per 5-minute bin). */
  source?: LiveSourceId;
}

export type LiveGridBin = FiveMinutePoint;

export interface LiveSourceIgnoredCounts {
  /** DSCOVR rows (never used). */
  forbidden: number;
  /** Sources other than SOLAR1, IMAP, ACE or DSCOVR. */
  unknown: number;
  /** SOLAR1/ACE rows without `active === true`. */
  inactive: number;
}

export interface LiveSourceSelection {
  /** Source of the newest usable pair (current source). */
  source: LiveSourceId | null;
  label: string;
  /** True when the newest pair/current source is a backup (IMAP or ACE). */
  fallbackUsed: boolean;
  /** Merged usable pairs, one source per 5-minute bin, oldest first. */
  rows: LiveSourcePair[];
  /** Sources that supplied at least one pair in the history. */
  usedSources: LiveSourceId[];
  /** True when at least one pair in the history came from IMAP. */
  imapBackupUsed: boolean;
  /** True when at least one pair in the history came from ACE. */
  aceBackupUsed: boolean;
  /** Newest usable observation of the current source (UTC ms), or null. */
  referenceMs: number | null;
  ignored: LiveSourceIgnoredCounts;
}

export interface LiveSourceSeries {
  selection: LiveSourceSelection;
  /** Filled 5-minute grid within the last 48 h (empty bins stay NaN). */
  grid: LiveGridBin[];
  /** Filled 5-minute grid of the last 7 h (empty bins stay NaN). */
  displayGrid: LiveGridBin[];
  /** Valid display bins for current values, chart and WINDMI, oldest first. */
  displayBins: FiveMinutePoint[];
  /** Valid filled history bins before the display window (up to 48 h). */
  historyBins: FiveMinutePoint[];
  /** Exactly 49 consecutive valid bins ending at the newest bin, or null. */
  probabilityBins: FiveMinutePoint[] | null;
  /** Exactly 49 consecutive valid bins ending 60 minutes earlier, or null. */
  trendBins: FiveMinutePoint[] | null;
  /** Length of the consecutive valid run ending at the newest bin after filling. */
  contiguousBins: number;
  stale: boolean;
  dataAgeMinutes: number | null;
  maxGapFillMinutes: number;
  /** Source of every grid bin; null for empty or forward-filled bins. */
  gridSources: (LiveSourceId | null)[];
  imapBackupBins: number;
  aceBackupBins: number;
}

export interface LiveSourceInfo {
  id: LiveSourceId | null;
  /** "SOLAR-1", "IMAP", "ACE" or "Keine zulässige Quelle". */
  name: string;
  fallbackUsed: boolean;
  imapBackupUsed: boolean;
  aceBackupUsed: boolean;
  /** Number of 5-minute bins in the 48 h grid supplied by IMAP / ACE. */
  imapBackupBins: number;
  aceBackupBins: number;
  sourcesUsed: LiveSourceId[];
  /** Newest usable observation (UTC ISO) or null. */
  magLatest: string | null;
  windLatest: string | null;
  stale: boolean;
  dataAgeMinutes: number | null;
  ignoredForbiddenRows: number;
  ignoredUnknownRows: number;
  ignoredInactiveRows: number;
}

export interface LiveWindmiResult {
  alNow: number;
  alMin: number;
  alMax: number;
  times: string[];
  al: number[];
  bz: number[];
  v: number[];
  vswKv: number[];
  onsets: { time: string; minutesAgo: number; alAtOnset: number }[];
}

export interface LiveSourceForecastCore {
  source: LiveSourceInfo;
  current: {
    time: string;
    by: number;
    bz: number;
    bt: number;
    v: number;
    n: number;
  } | null;
  delayMinutes: number | null;
  coupling: { newellNow: number; newellMean30: number } | null;
  probability: ProbabilityResult | null;
  probabilityError: string | null;
  probabilityTrend: { previousPercent: number; deltaPp: number } | null;
  windmi: LiveWindmiResult | null;
  oval: (AuroralOval & { earthTime: string }) | null;
  seriesLength: number;
  contiguousBins: number;
  warnings: string[];
}

export interface LiveSourceOptions {
  /** Evaluation time for the freshness gate; defaults to Date.now(). */
  nowMs?: number;
  /** Missing runs up to this length are filled forward; default 30 min. */
  maxGapFillMinutes?: number;
  /** Run WINDMI and oval (default true). Validation may switch it off for fast scans. */
  computeWindmi?: boolean;
}

interface ParsedMagRow {
  timeMs: number;
  source: LiveSourceId;
  by: number;
  bz: number;
}

interface ParsedWindRow {
  minuteMs: number;
  source: LiveSourceId;
  speed: number;
  vx: number;
  n: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteOrNaN(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
}

function parseSwpcTime(value: unknown): number {
  if (typeof value !== "string") return Number.NaN;
  const text = value.trim();
  if (!text) return Number.NaN;
  // SWPC time_tag has no timezone suffix but is UTC.
  const ms = Date.parse(/[Zz]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function normalizeSource(value: unknown): string {
  return typeof value === "string" ? value.trim().toUpperCase() : "";
}

export function liveSourceLabel(source: LiveSourceId | null): string {
  if (source === LIVE_PRIMARY_SOURCE) return "SOLAR-1";
  if (source === LIVE_IMAP_SOURCE) return "IMAP";
  if (source === LIVE_BACKUP_SOURCE) return "ACE";
  return "Keine zulässige Quelle";
}

function classifyRow(
  raw: unknown,
  ignored: LiveSourceIgnoredCounts,
): { source: LiveSourceId; row: Record<string, unknown> } | null {
  if (!isRecord(raw)) return null;
  const source = normalizeSource(raw.source);
  if (!ALLOWED_SOURCES.has(source)) {
    if (FORBIDDEN_SOURCES.has(source)) ignored.forbidden++;
    else ignored.unknown++;
    return null;
  }
  // SOLAR1 and ACE are operationally flagged; SWPC marks IMAP rows inactive
  // even when they carry complete measurements. IMAP is accepted as backup.
  if (raw.active !== true && source !== LIVE_IMAP_SOURCE) {
    ignored.inactive++;
    return null;
  }
  return { source: source as LiveSourceId, row: raw };
}

function parseMagPayload(payload: unknown, ignored: LiveSourceIgnoredCounts): ParsedMagRow[] {
  if (!Array.isArray(payload)) return [];
  const out: ParsedMagRow[] = [];
  for (const raw of payload) {
    const classified = classifyRow(raw, ignored);
    if (!classified) continue;
    const timeMs = parseSwpcTime(classified.row.time_tag);
    if (!Number.isFinite(timeMs)) continue;
    out.push({
      timeMs,
      source: classified.source,
      by: finiteOrNaN(classified.row.by_gsm),
      bz: finiteOrNaN(classified.row.bz_gsm),
    });
  }
  return out;
}

function parseWindPayload(payload: unknown, ignored: LiveSourceIgnoredCounts): ParsedWindRow[] {
  if (!Array.isArray(payload)) return [];
  const out: ParsedWindRow[] = [];
  for (const raw of payload) {
    const classified = classifyRow(raw, ignored);
    if (!classified) continue;
    const timeMs = parseSwpcTime(classified.row.time_tag);
    if (!Number.isFinite(timeMs)) continue;
    out.push({
      minuteMs: Math.floor(timeMs / MINUTE_MS) * MINUTE_MS,
      source: classified.source,
      speed: finiteOrNaN(classified.row.proton_speed),
      vx: finiteOrNaN(classified.row.proton_vx_gse),
      n: finiteOrNaN(classified.row.proton_density),
    });
  }
  return out;
}

/**
 * Select the primary source and fill missing SOLAR-1 5-minute bins from the
 * IMAP backup (then ACE as last resort). One source per bin; DSCOVR, unknown
 * and inactive SOLAR1/ACE rows are rejected.
 */
export function selectLiveSource(magPayload: unknown, windPayload: unknown): LiveSourceSelection {
  const ignored: LiveSourceIgnoredCounts = { forbidden: 0, unknown: 0, inactive: 0 };
  const magRows = parseMagPayload(magPayload, ignored);
  const windRows = parseWindPayload(windPayload, ignored);

  const pairsFor = (source: LiveSourceId): LiveSourcePair[] => {
    // Older pipeline behaviour: duplicate wind minutes keep the last row.
    const windByMinute = new Map<number, ParsedWindRow>();
    for (const row of windRows) {
      if (row.source === source) windByMinute.set(row.minuteMs, row);
    }
    const pairs: LiveSourcePair[] = [];
    for (const m of magRows) {
      if (m.source !== source) continue;
      const key = Math.floor(m.timeMs / MINUTE_MS);
      const w =
        windByMinute.get(key * MINUTE_MS) ??
        windByMinute.get((key - 1) * MINUTE_MS) ??
        windByMinute.get((key + 1) * MINUTE_MS);
      const v = w
        ? Number.isFinite(w.speed)
          ? w.speed
          : Number.isFinite(w.vx)
            ? Math.abs(w.vx)
            : Number.NaN
        : Number.NaN;
      const n = w ? w.n : Number.NaN;
      if (
        !Number.isFinite(m.by) ||
        !Number.isFinite(m.bz) ||
        !Number.isFinite(v) ||
        !Number.isFinite(n)
      ) {
        continue;
      }
      pairs.push({ t: m.timeMs, by: m.by, bz: m.bz, v, n });
    }
    pairs.sort((a, b) => a.t - b.t);
    return pairs;
  };

  const pairsBySource: Record<LiveSourceId, LiveSourcePair[]> = {
    [LIVE_PRIMARY_SOURCE]: pairsFor(LIVE_PRIMARY_SOURCE),
    [LIVE_IMAP_SOURCE]: pairsFor(LIVE_IMAP_SOURCE),
    [LIVE_BACKUP_SOURCE]: pairsFor(LIVE_BACKUP_SOURCE),
  };
  const newestOf = (source: LiveSourceId): number | null => {
    const rows = pairsBySource[source];
    return rows.length > 0 ? rows[rows.length - 1].t : null;
  };
  const primaryNewest = newestOf(LIVE_PRIMARY_SOURCE);
  const imapNewest = newestOf(LIVE_IMAP_SOURCE);
  const aceNewest = newestOf(LIVE_BACKUP_SOURCE);
  const backups = [
    { id: LIVE_IMAP_SOURCE as LiveSourceId, newest: imapNewest },
    { id: LIVE_BACKUP_SOURCE as LiveSourceId, newest: aceNewest },
  ].filter((entry): entry is { id: LiveSourceId; newest: number } => entry.newest !== null);
  backups.sort((a, b) => b.newest - a.newest || (a.id === LIVE_IMAP_SOURCE ? -1 : 1));
  const newestBackup = backups.length > 0 ? backups[0] : null;

  let currentSource: LiveSourceId | null = null;
  let referenceMs: number | null = null;
  if (primaryNewest !== null) {
    const backupClearlyNewer =
      newestBackup !== null &&
      primaryNewest + LIVE_SOURCE_MAX_AGE_MINUTES * MINUTE_MS < newestBackup.newest;
    if (backupClearlyNewer && newestBackup !== null) {
      currentSource = newestBackup.id;
      referenceMs = newestBackup.newest;
    } else {
      currentSource = LIVE_PRIMARY_SOURCE;
      referenceMs = primaryNewest;
    }
  } else if (newestBackup !== null) {
    currentSource = newestBackup.id;
    referenceMs = newestBackup.newest;
  }
  if (currentSource === null || referenceMs === null) {
    return {
      source: null,
      label: liveSourceLabel(null),
      fallbackUsed: false,
      rows: [],
      usedSources: [],
      imapBackupUsed: false,
      aceBackupUsed: false,
      referenceMs: null,
      ignored,
    };
  }

  // One source per 5-minute bin: SOLAR1 wins if present, then IMAP, then ACE.
  // Rows after the current reference are ignored so a backup cannot shift the
  // present into the future while SOLAR1 is still fresh.
  const historyStart = referenceMs - WINDMI_HISTORY_MS;
  const bins = new Map<number, { source: LiveSourceId; pairs: LiveSourcePair[] }>();
  for (const source of [LIVE_PRIMARY_SOURCE, LIVE_IMAP_SOURCE, LIVE_BACKUP_SOURCE] as const) {
    for (const pair of pairsBySource[source]) {
      if (pair.t > referenceMs || pair.t < historyStart) continue;
      const key = Math.floor(pair.t / LIVE_STEP_MS) * LIVE_STEP_MS;
      const existing = bins.get(key);
      if (existing) {
        if (existing.source === source) existing.pairs.push(pair);
        continue;
      }
      bins.set(key, { source, pairs: [pair] });
    }
  }
  const rows: LiveSourcePair[] = [];
  for (const key of [...bins.keys()].sort((a, b) => a - b)) {
    const entry = bins.get(key)!;
    for (const pair of entry.pairs) rows.push({ ...pair, source: entry.source });
  }
  const used = new Set(rows.map((row) => row.source).filter(Boolean) as LiveSourceId[]);
  const usedSources = [LIVE_PRIMARY_SOURCE, LIVE_IMAP_SOURCE, LIVE_BACKUP_SOURCE].filter((source) =>
    used.has(source),
  ) as LiveSourceId[];

  return {
    source: currentSource,
    label: liveSourceLabel(currentSource),
    fallbackUsed: currentSource !== LIVE_PRIMARY_SOURCE,
    rows,
    usedSources,
    imapBackupUsed: usedSources.includes(LIVE_IMAP_SOURCE),
    aceBackupUsed: usedSources.includes(LIVE_BACKUP_SOURCE),
    referenceMs,
    ignored,
  };
}

export function isValidLiveBin(point: Pick<FiveMinutePoint, "by" | "bz" | "v" | "n">): boolean {
  return (
    Number.isFinite(point.by) &&
    Number.isFinite(point.bz) &&
    Number.isFinite(point.v) &&
    Number.isFinite(point.n)
  );
}

/**
 * Fill runs of missing bins forward with the previous valid bin when the
 * complete run is at most `maxGapFillMinutes` long. Longer runs stay empty.
 */
export function fillShortGridGaps(
  grid: FiveMinutePoint[],
  maxGapFillMinutes = LIVE_GAP_FILL_DEFAULT_MINUTES,
): FiveMinutePoint[] {
  const out = grid.map((p) => ({ ...p }));
  const maxMissingBins = Math.max(0, Math.floor(maxGapFillMinutes / 5));
  let previousValid: FiveMinutePoint | null = null;
  let i = 0;
  while (i < out.length) {
    if (isValidLiveBin(out[i])) {
      previousValid = out[i];
      i++;
      continue;
    }
    let j = i;
    while (j < out.length && !isValidLiveBin(out[j])) j++;
    const run = j - i;
    if (previousValid && maxMissingBins > 0 && run <= maxMissingBins) {
      for (let k = i; k < j; k++) {
        out[k] = {
          t: out[k].t,
          by: previousValid.by,
          bz: previousValid.bz,
          v: previousValid.v,
          n: previousValid.n,
        };
      }
      previousValid = out[j - 1];
    }
    i = j;
  }
  return out;
}

function fillShortGridGapsWithSources(
  grid: FiveMinutePoint[],
  sources: (LiveSourceId | null)[],
  maxGapFillMinutes: number,
): { grid: FiveMinutePoint[]; sources: (LiveSourceId | null)[] } {
  const out = grid.map((p) => ({ ...p }));
  const outSources = sources.slice();
  const maxMissingBins = Math.max(0, Math.floor(maxGapFillMinutes / 5));
  let previousValid: FiveMinutePoint | null = null;
  let i = 0;
  while (i < out.length) {
    if (isValidLiveBin(out[i])) {
      previousValid = out[i];
      i++;
      continue;
    }
    let j = i;
    while (j < out.length && !isValidLiveBin(out[j])) j++;
    const run = j - i;
    if (previousValid && maxMissingBins > 0 && run <= maxMissingBins) {
      for (let k = i; k < j; k++) {
        out[k] = {
          t: out[k].t,
          by: previousValid.by,
          bz: previousValid.bz,
          v: previousValid.v,
          n: previousValid.n,
        };
        outSources[k] = null;
      }
    }
    i = j;
  }
  return { grid: out, sources: outSources };
}

/** Fixed UTC 5-minute grid plus the source of every original valid bin. */
export function buildLiveFiveMinuteGridWithSources(
  rows: LiveSourcePair[],
  maxGapFillMinutes = LIVE_GAP_FILL_DEFAULT_MINUTES,
): { grid: LiveGridBin[]; sources: (LiveSourceId | null)[] } {
  if (rows.length === 0) return { grid: [], sources: [] };
  const ordered = rows.slice().sort((a, b) => a.t - b.t);
  const firstBin = Math.floor(ordered[0].t / LIVE_STEP_MS) * LIVE_STEP_MS;
  const lastBin = Math.floor(ordered[ordered.length - 1].t / LIVE_STEP_MS) * LIVE_STEP_MS;
  const count = Math.round((lastBin - firstBin) / LIVE_STEP_MS) + 1;
  const sums = Array.from({ length: count }, () => ({
    by: 0,
    bz: 0,
    v: 0,
    n: 0,
    k: 0,
    source: null as LiveSourceId | null,
  }));
  for (const row of ordered) {
    const idx = Math.round((Math.floor(row.t / LIVE_STEP_MS) * LIVE_STEP_MS - firstBin) / LIVE_STEP_MS);
    if (idx < 0 || idx >= count) continue;
    const bin = sums[idx];
    if (Number.isFinite(row.by)) bin.by += row.by;
    if (Number.isFinite(row.bz)) bin.bz += row.bz;
    if (Number.isFinite(row.v)) bin.v += row.v;
    if (Number.isFinite(row.n)) bin.n += row.n;
    bin.k++;
    if (row.source) {
      if (bin.source === null) bin.source = row.source;
      else if (bin.source !== row.source) bin.source = null;
    }
  }
  const raw: FiveMinutePoint[] = sums.map((bin, idx) => {
    if (bin.k === 0) {
      return { t: firstBin + idx * LIVE_STEP_MS, by: Number.NaN, bz: Number.NaN, v: Number.NaN, n: Number.NaN };
    }
    return {
      t: firstBin + idx * LIVE_STEP_MS,
      by: bin.by / bin.k,
      bz: bin.bz / bin.k,
      v: bin.v / bin.k,
      n: bin.n / bin.k,
    };
  });
  const sources = sums.map((bin) => bin.source);
  return fillShortGridGapsWithSources(raw, sources, maxGapFillMinutes);
}

/** Fixed UTC 5-minute grid from the oldest to the newest pair; empty bins stay NaN. */
export function buildLiveFiveMinuteGrid(
  rows: LiveSourcePair[],
  maxGapFillMinutes = LIVE_GAP_FILL_DEFAULT_MINUTES,
): LiveGridBin[] {
  return buildLiveFiveMinuteGridWithSources(rows, maxGapFillMinutes).grid;
}

/** Number of consecutive valid bins ending at `endIndex` (inclusive). */
export function countContiguousValidEndingAt(grid: FiveMinutePoint[], endIndex: number): number {
  let count = 0;
  for (let i = Math.min(endIndex, grid.length - 1); i >= 0; i--) {
    if (!isValidLiveBin(grid[i])) break;
    count++;
  }
  return count;
}

function toPoint(bin: FiveMinutePoint): FiveMinutePoint {
  return { t: bin.t, by: bin.by, bz: bin.bz, v: bin.v, n: bin.n };
}

/** Apply the source policy and build the fixed 5-minute series for the main model. */
export function buildLiveSourceSeries(
  magPayload: unknown,
  windPayload: unknown,
  options: LiveSourceOptions = {},
): LiveSourceSeries {
  const nowMs = options.nowMs ?? Date.now();
  const maxGapFillMinutes = options.maxGapFillMinutes ?? LIVE_GAP_FILL_DEFAULT_MINUTES;
  const selection = selectLiveSource(magPayload, windPayload);
  const referenceMs = selection.referenceMs;
  let dataAgeMinutes: number | null = null;
  let stale = false;
  if (referenceMs !== null) {
    const ageMs = nowMs - referenceMs;
    dataAgeMinutes = Math.max(0, Math.ceil(ageMs / MINUTE_MS));
    stale = ageMs > LIVE_SOURCE_MAX_AGE_MINUTES * MINUTE_MS;
  }
  if (selection.source === null || referenceMs === null) {
    return {
      selection,
      grid: [],
      displayGrid: [],
      displayBins: [],
      historyBins: [],
      probabilityBins: null,
      trendBins: null,
      contiguousBins: 0,
      stale: false,
      dataAgeMinutes: null,
      maxGapFillMinutes,
      gridSources: [],
      imapBackupBins: 0,
      aceBackupBins: 0,
    };
  }

  const historyCutoff = referenceMs - WINDMI_HISTORY_MS;
  const rows48 = selection.rows.filter((row) => row.t >= historyCutoff);
  const builtGrid = buildLiveFiveMinuteGridWithSources(rows48, maxGapFillMinutes);
  const grid = builtGrid.grid;
  const gridSources = builtGrid.sources;
  const latestBinT = Math.floor(referenceMs / LIVE_STEP_MS) * LIVE_STEP_MS;
  const displayStart = latestBinT - DISPLAY_WINDOW_MS;
  const displayGrid = grid.filter((bin) => bin.t >= displayStart);
  const displayBins = displayGrid.filter(isValidLiveBin).map(toPoint);
  const historyBins = grid.filter((bin) => bin.t < displayStart && isValidLiveBin(bin)).map(toPoint);

  const contiguousBins =
    displayGrid.length > 0 ? countContiguousValidEndingAt(displayGrid, displayGrid.length - 1) : 0;
  let probabilityBins: FiveMinutePoint[] | null = null;
  if (contiguousBins >= MIN_SERIES_LENGTH) {
    probabilityBins = displayGrid
      .slice(displayGrid.length - MIN_SERIES_LENGTH)
      .map(toPoint);
  }

  const trendTarget = latestBinT - 60 * MINUTE_MS;
  const trendIndex = displayGrid.findIndex((bin) => bin.t === trendTarget);
  let trendBins: FiveMinutePoint[] | null = null;
  if (
    trendIndex >= 0 &&
    isValidLiveBin(displayGrid[trendIndex]) &&
    countContiguousValidEndingAt(displayGrid, trendIndex) >= MIN_SERIES_LENGTH
  ) {
    trendBins = displayGrid
      .slice(trendIndex - MIN_SERIES_LENGTH + 1, trendIndex + 1)
      .map(toPoint);
  }

  return {
    selection,
    grid,
    displayGrid,
    displayBins,
    historyBins,
    probabilityBins,
    trendBins,
    contiguousBins,
    stale,
    dataAgeMinutes,
    maxGapFillMinutes,
    gridSources,
    imapBackupBins: gridSources.filter((source) => source === LIVE_IMAP_SOURCE).length,
    aceBackupBins: gridSources.filter((source) => source === LIVE_BACKUP_SOURCE).length,
  };
}

/**
 * Run the main pipeline (source policy, grid, model 3.0.0, WINDMI, oval) on the
 * two raw SWPC payloads. Pure and deterministic for a given `nowMs`.
 */
export function buildLiveSourceForecast(
  magPayload: unknown,
  windPayload: unknown,
  options: LiveSourceOptions = {},
): LiveSourceForecastCore {
  const series = buildLiveSourceSeries(magPayload, windPayload, options);
  const selection = series.selection;
  const sourceInfo: LiveSourceInfo = {
    id: selection.source,
    name: selection.label,
    fallbackUsed: selection.fallbackUsed,
    imapBackupUsed: selection.imapBackupUsed,
    aceBackupUsed: selection.aceBackupUsed,
    imapBackupBins: series.imapBackupBins,
    aceBackupBins: series.aceBackupBins,
    sourcesUsed: selection.usedSources,
    magLatest: selection.referenceMs !== null ? new Date(selection.referenceMs).toISOString() : null,
    windLatest: selection.referenceMs !== null ? new Date(selection.referenceMs).toISOString() : null,
    stale: series.stale,
    dataAgeMinutes: series.dataAgeMinutes,
    ignoredForbiddenRows: selection.ignored.forbidden,
    ignoredUnknownRows: selection.ignored.unknown,
    ignoredInactiveRows: selection.ignored.inactive,
  };
  const warnings: string[] = [];
  const empty: LiveSourceForecastCore = {
    source: sourceInfo,
    current: null,
    delayMinutes: null,
    coupling: null,
    probability: null,
    probabilityError: null,
    probabilityTrend: null,
    windmi: null,
    oval: null,
    seriesLength: 0,
    contiguousBins: 0,
    warnings,
  };
  if (selection.source === null || selection.referenceMs === null || series.displayBins.length === 0) {
    empty.probabilityError =
      "Keine nutzbare SWPC-Quelle: SOLAR-1, IMAP und ACE liefern keine vollständigen Magnetfeld- und Plasmawerte (DSCOVR und unbekannte Quellen werden verworfen; je 5-Minuten-Bin wird genau eine Quelle verwendet).";
    return empty;
  }

  const latest = selection.rows[selection.rows.length - 1];
  const latestBin = series.displayBins[series.displayBins.length - 1];
  const delaySeconds = (1.5e9 - 10 * RE) / (Math.max(latest.v, 50) * 1000);
  const delayMinutes = +(delaySeconds / 60).toFixed(0);

  const current = {
    time: new Date(latestBin.t).toISOString(),
    by: +latestBin.by.toFixed(2),
    bz: +latestBin.bz.toFixed(2),
    bt: +Math.hypot(latestBin.by, latestBin.bz).toFixed(2),
    v: +latestBin.v.toFixed(1),
    n: +latestBin.n.toFixed(2),
  };

  let probability: ProbabilityResult | null = null;
  let probabilityError: string | null = null;
  if (series.stale) {
    probabilityError = `SWPC-Daten veraltet: Die jüngste nutzbare Beobachtung der Quelle ${selection.label} ist ${series.dataAgeMinutes} min alt (Grenze ${LIVE_SOURCE_MAX_AGE_MINUTES} min). Deshalb wird keine Wahrscheinlichkeit berechnet.`;
  } else if (series.probabilityBins) {
    probability = predictOnsetProbability(series.probabilityBins, PROB_MODEL);
    if (!probability) {
      probabilityError = "Merkmale konnten aus den verfügbaren Daten nicht berechnet werden.";
    }
  } else {
    probabilityError = `Zu wenige durchgehende 5-Minuten-Werte für das Wahrscheinlichkeitsmodell (${series.contiguousBins} von mindestens ${MIN_SERIES_LENGTH}). Es werden höchstens ${series.maxGapFillMinutes} Minuten Lücke aufgefüllt.`;
  }

  let probabilityTrend: LiveSourceForecastCore["probabilityTrend"] = null;
  if (probability && !series.stale && series.trendBins) {
    const earlier = predictOnsetProbability(series.trendBins, PROB_MODEL);
    if (earlier) {
      probabilityTrend = {
        previousPercent: earlier.percent,
        deltaPp: +((probability.probability - earlier.probability) * 100).toFixed(1),
      };
    }
  }

  const lastNewell = newellRate(latestBin.by, latestBin.bz, latestBin.v);
  const tail = series.displayBins.slice(-6);
  const mean30 = tail.reduce((sum, p) => sum + newellRate(p.by, p.bz, p.v), 0) / tail.length;
  const coupling = { newellNow: +lastNewell.toFixed(0), newellMean30: +mean30.toFixed(0) };

  let windmi: LiveWindmiResult | null = null;
  let oval: LiveSourceForecastCore["oval"] = null;
  const computeWindmi = options.computeWindmi !== false;
  if (computeWindmi) {
    if (series.displayBins.length >= LIVE_WINDMI_MIN_BINS) {
      if (
        series.historyBins.length === 0 ||
        latest.t - series.historyBins[0].t < WINDMI_HISTORY_MS
      ) {
        warnings.push("Wenig Vorgeschichte für WINDMI; das Modell kann sich noch einschwingen.");
      }
      const samples: SolarWindSample[] = [...series.historyBins, ...series.displayBins].map((p) => ({
        t: p.t,
        by: p.by,
        bz: p.bz,
        v: p.v,
      }));
      const historyLength = series.historyBins.length;
      const sim = simulateWindmi(samples, { dtSeconds: 5, lambdaAL: 3275 });
      const al = sim.alModel.slice(historyLength);
      const firstDisplayT = series.displayBins[0].t;
      const onsets = detectOnsets5Min(sim.alModel, sim.times).filter((o) => o.time >= firstDisplayT);
      windmi = {
        alNow: +al[al.length - 1].toFixed(1),
        alMin: +Math.min(...al).toFixed(1),
        alMax: +Math.max(...al).toFixed(1),
        times: sim.times.slice(historyLength).map((t) => new Date(t).toISOString()),
        al: al.map((x) => +x.toFixed(1)),
        bz: series.displayBins.map((p) => +p.bz.toFixed(2)),
        v: series.displayBins.map((p) => +p.v.toFixed(1)),
        vswKv: sim.vsw.slice(historyLength).map((x) => +(x / 1000).toFixed(2)),
        onsets: onsets.map((o) => ({
          time: new Date(o.time).toISOString(),
          minutesAgo: +((latest.t - o.time) / MINUTE_MS).toFixed(0),
          alAtOnset: +o.alAtOnset.toFixed(1),
        })),
      };
      const ovalRaw = predictAuroralOval(windmi.alNow);
      if (ovalRaw) {
        oval = { ...ovalRaw, earthTime: new Date(latestBin.t + delayMinutes * MINUTE_MS).toISOString() };
      }
    } else {
      warnings.push("Zu wenige Solarwind-Daten für den WINDMI-Lauf.");
    }
  }

  if (series.stale) {
    warnings.push(
      `SWPC-Daten veraltet: jüngste nutzbare Beobachtung der Quelle ${selection.label} ist ${series.dataAgeMinutes} min alt (Grenze ${LIVE_SOURCE_MAX_AGE_MINUTES} min).`,
    );
  } else if (series.contiguousBins < MIN_SERIES_LENGTH) {
    warnings.push(
      `Datenlücke: Für die Wahrscheinlichkeit fehlen durchgehende 5-Minuten-Werte (${series.contiguousBins} von mindestens ${MIN_SERIES_LENGTH}).`,
    );
  }
  if (latest.v > 900 || latest.v < 150) {
    warnings.push("Ungewöhnliche Solarwind-Geschwindigkeit; Datenquelle prüfen.");
  }
  if (sourceInfo.imapBackupUsed) {
    warnings.push(
      `IMAP-Backup: ${sourceInfo.imapBackupBins} 5-Minuten-Werte stammen aus IMAP statt SOLAR-1 (Lückenfüllung, gekennzeichnet).`,
    );
  }

  return {
    source: sourceInfo,
    current,
    delayMinutes,
    coupling,
    probability,
    probabilityError,
    probabilityTrend,
    windmi,
    oval,
    seriesLength: series.displayBins.length,
    contiguousBins: series.contiguousBins,
    warnings,
  };
}
