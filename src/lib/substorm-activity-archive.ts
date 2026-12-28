/**
 * Compact archive of actually issued activity forecasts.
 *
 * The scheduled workflow `.github/workflows/activity-check.yml` computes the same four
 * values as the tile every ~15 minutes and appends one record to `activity_history.json`
 * on the orphan branch `activity-log`. The web app reads that public file and labels it
 * as archived issued values, in contrast to a reconstruction or a later verification.
 *
 * Records contain only derived values: issue time, status, source, data age, quality gates
 * and four nT values (H=30 mean/upper, H=60 mean/upper). No raw SWPC rows and no SuperMAG
 * labels are stored.
 */
import type { ActivityForecastStatus } from "./substorm-activity.ts";

export const ACTIVITY_ARCHIVE_SCHEMA = "activity-archive/1";
export const ACTIVITY_ARCHIVE_RETAIN_DAYS = 32;
export const ACTIVITY_ARCHIVE_MAX_RECORDS = 4200;
export const ACTIVITY_ARCHIVE_STEP_MINUTES = 15;
export const ACTIVITY_ARCHIVE_DEFAULT_URL =
  "https://raw.githubusercontent.com/kai1973i/substorm-aurora-data/activity-log/activity_history.json";

export const ACTIVITY_ARCHIVE_SERIES = [
  { key: "h30_tweedie15", horizon: 30, model: "tweedie15", index: 0, label: "H=30 Mittel" },
  { key: "h30_quantile75_full", horizon: 30, model: "quantile75_full", index: 1, label: "H=30 oberes Quartil" },
  { key: "h60_tweedie15", horizon: 60, model: "tweedie15", index: 2, label: "H=60 Mittel" },
  { key: "h60_quantile75_full", horizon: 60, model: "quantile75_full", index: 3, label: "H=60 oberes Quartil" },
] as const;

export type ActivityArchiveValueTuple = [
  number | null,
  number | null,
  number | null,
  number | null,
];

export type ActivityArchiveQualityTuple = [
  number | null,
  number | null,
  number | null,
  number | null,
];

export type ActivityArchiveStatusKind =
  | "ok"
  | "stale"
  | "incomplete"
  | "data_error"
  | "model_error";

const STATUSES = new Set<string>(["ok", "stale", "incomplete", "data_error", "model_error"]);

export interface ActivityArchiveRecord {
  /** Issue time (UTC ISO string, whole minute). */
  t: string;
  /** Status at issue time. */
  s: ActivityArchiveStatusKind;
  /** Active SWPC source ("SOLAR1", "IMAP" or "ACE"); null if unavailable. */
  src: string | null;
  /** True when IMAP supplied at least one input value at issue time (backup). */
  imap?: boolean;
  /** True when ACE supplied at least one input value at issue time (last backup). */
  ace?: boolean;
  /** Data age at issue time, minutes rounded up. */
  age: number | null;
  /** [rawCoverage120, imfValidFrac120, plasmaValidFrac120, tailGapMinutes]. */
  q: ActivityArchiveQualityTuple;
  /** Four issued nT values in ACTIVITY_ARCHIVE_SERIES order, or null when none issued. */
  v: ActivityArchiveValueTuple | null;
}

export interface ActivityArchive {
  schema: string;
  updatedAt: string | null;
  retainedDays: number;
  records: ActivityArchiveRecord[];
}

export interface ActivityArchiveFetchResult {
  archive: ActivityArchive | null;
  error: string | null;
  unavailable: boolean;
}

export interface ActivityArchiveState {
  archive: ActivityArchive | null;
  loading: boolean;
  error: string | null;
  unavailable: boolean;
}

export interface AppendActivityArchiveResult {
  archive: ActivityArchive;
  changed: boolean;
  added: boolean;
  replaced: boolean;
}

function roundOrNull(value: number | null | undefined, digits: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Build one archive record from the live activity tile status. Pure. */
export function buildActivityArchiveRecord(
  status: ActivityForecastStatus,
  nowMs: number,
): ActivityArchiveRecord {
  const issueMs = status.issueMs ?? Math.floor(nowMs / 60_000) * 60_000;
  const s: ActivityArchiveStatusKind =
    status.status === "loading" ? "data_error" : status.status;
  const q: ActivityArchiveQualityTuple = status.quality
    ? [
        roundOrNull(status.quality.rawCoverage120, 4),
        roundOrNull(status.quality.imfValidFrac120, 4),
        roundOrNull(status.quality.plasmaValidFrac120, 4),
        roundOrNull(status.quality.tailGapMinutes, 1),
      ]
    : [null, null, null, null];
  let v: ActivityArchiveValueTuple | null = null;
  if (s === "ok" && status.predictions) {
    v = [
      roundOrNull(status.predictions[30].tweedie15.valueNt, 2),
      roundOrNull(status.predictions[30].quantile75_full.valueNt, 2),
      roundOrNull(status.predictions[60].tweedie15.valueNt, 2),
      roundOrNull(status.predictions[60].quantile75_full.valueNt, 2),
    ];
  }
  return {
    t: new Date(issueMs).toISOString(),
    s,
    src: status.source,
    ...(status.imapBackupUsed ? { imap: true } : {}),
    ...(status.aceBackupUsed ? { ace: true } : {}),
    age: status.dataAgeMinutes,
    q,
    v,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNullableNumbers(value: unknown, length: number, context: string): (number | null)[] {
  if (!Array.isArray(value) || value.length !== length) {
    throw new Error(`${context}: erwartet ${length} Werte.`);
  }
  return value.map((item, index) => {
    if (item === null) return null;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    throw new Error(`${context}: Wert ${index} ist weder Zahl noch null.`);
  });
}

/** Parse and validate an archive JSON text or object. Throws on structural errors. */
export function parseActivityArchive(input: unknown): ActivityArchive {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch {
      throw new Error("Aktivitätsarchiv ist kein gültiges JSON.");
    }
  }
  if (!isRecord(raw)) throw new Error("Aktivitätsarchiv ist kein JSON-Objekt.");
  if (raw.schema !== ACTIVITY_ARCHIVE_SCHEMA) {
    throw new Error(`Aktivitätsarchivschema ${String(raw.schema)} wird nicht unterstützt.`);
  }
  if (!Array.isArray(raw.records)) throw new Error("Aktivitätsarchiv enthält keine Datensatzliste.");
  const records: ActivityArchiveRecord[] = [];
  for (let i = 0; i < raw.records.length; i++) {
    const item = raw.records[i];
    const context = `Aktivitätsarchivdatensatz ${i}`;
    if (!isRecord(item)) throw new Error(`${context} ist kein Objekt.`);
    if (typeof item.t !== "string" || !Number.isFinite(Date.parse(item.t))) {
      throw new Error(`${context}: Zeitstempel fehlt oder ist ungültig.`);
    }
    const t = new Date(Date.parse(item.t)).toISOString();
    if (typeof item.s !== "string" || !STATUSES.has(item.s)) {
      throw new Error(`${context}: Status ungültig.`);
    }
    const s = item.s as ActivityArchiveStatusKind;
    if (item.src !== null && item.src !== undefined && typeof item.src !== "string") {
      throw new Error(`${context}: Quelle ungültig.`);
    }
    const src = typeof item.src === "string" ? item.src : null;
    if (item.imap !== undefined && typeof item.imap !== "boolean") {
      throw new Error(`${context}: IMAP-Backup-Kennzeichen ungültig.`);
    }
    if (item.ace !== undefined && typeof item.ace !== "boolean") {
      throw new Error(`${context}: ACE-Backup-Kennzeichen ungültig.`);
    }
    const imap = item.imap === true;
    const ace = item.ace === true;
    if (item.age !== null && item.age !== undefined && (typeof item.age !== "number" || !Number.isFinite(item.age))) {
      throw new Error(`${context}: Datenalter ungültig.`);
    }
    const age = typeof item.age === "number" ? item.age : null;
    const q: ActivityArchiveQualityTuple =
      item.q === null || item.q === undefined
        ? [null, null, null, null]
        : (readNullableNumbers(item.q, 4, `${context}.q`) as ActivityArchiveQualityTuple);
    let v: ActivityArchiveValueTuple | null = null;
    if (item.v !== null && item.v !== undefined) {
      const values = readNullableNumbers(item.v, 4, `${context}.v`);
      if (s !== "ok") {
        v = null;
      } else {
        if (values.some((value) => value === null || value < 0)) {
          throw new Error(`${context}: nT-Werte müssen bei Status ok nichtnegativ und vollständig sein.`);
        }
        v = values as ActivityArchiveValueTuple;
      }
    }
    records.push({
      t,
      s,
      src,
      ...(imap ? { imap: true } : {}),
      ...(ace ? { ace: true } : {}),
      age,
      q,
      v,
    });
  }
  records.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  return {
    schema: ACTIVITY_ARCHIVE_SCHEMA,
    updatedAt:
      typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))
        ? raw.updatedAt
        : null,
    retainedDays:
      typeof raw.retainedDays === "number" && Number.isFinite(raw.retainedDays)
        ? raw.retainedDays
        : ACTIVITY_ARCHIVE_RETAIN_DAYS,
    records,
  };
}

export function emptyActivityArchive(): ActivityArchive {
  return {
    schema: ACTIVITY_ARCHIVE_SCHEMA,
    updatedAt: null,
    retainedDays: ACTIVITY_ARCHIVE_RETAIN_DAYS,
    records: [],
  };
}

/** Insert one record, deduplicate by issue minute, prune old records and keep a size cap. */
export function appendActivityArchive(
  existing: ActivityArchive,
  record: ActivityArchiveRecord,
  options: { nowMs: number; retainDays?: number },
): AppendActivityArchiveResult {
  const retainDays = options.retainDays ?? existing.retainedDays ?? ACTIVITY_ARCHIVE_RETAIN_DAYS;
  const records = existing.records.map((r) => ({ ...r }));
  let added = false;
  let replaced = false;
  let changed = false;
  const index = records.findIndex((r) => r.t === record.t);
  if (index >= 0) {
    const current = records[index];
    if (record.s === "ok" && current.s !== "ok" && record.v !== null) {
      records[index] = { ...record };
      replaced = true;
      changed = true;
    }
  } else {
    records.push({ ...record });
    added = true;
    changed = true;
  }
  const cutoff = options.nowMs - retainDays * 86_400_000;
  let pruned = records.filter((r) => Date.parse(r.t) >= cutoff);
  if (pruned.length !== records.length) changed = true;
  if (pruned.length > ACTIVITY_ARCHIVE_MAX_RECORDS) {
    pruned = pruned.slice(pruned.length - ACTIVITY_ARCHIVE_MAX_RECORDS);
    changed = true;
  }
  pruned.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  if (!changed) return { archive: existing, changed: false, added: false, replaced: false };
  return {
    archive: {
      schema: ACTIVITY_ARCHIVE_SCHEMA,
      updatedAt: new Date(options.nowMs).toISOString(),
      retainedDays: retainDays,
      records: pruned,
    },
    changed: true,
    added,
    replaced,
  };
}

/** Union two archives by issue minute; a valid ok record in `primary` replaces a non-ok one. */
export function mergeActivityArchives(
  primary: ActivityArchive,
  other: ActivityArchive,
  options: { nowMs: number; retainDays?: number },
): AppendActivityArchiveResult {
  const retainDays = options.retainDays ?? primary.retainedDays ?? ACTIVITY_ARCHIVE_RETAIN_DAYS;
  const byTime = new Map<string, ActivityArchiveRecord>();
  for (const record of other.records) byTime.set(record.t, { ...record });
  for (const record of primary.records) {
    const current = byTime.get(record.t);
    if (!current || (record.s === "ok" && current.s !== "ok" && record.v !== null)) {
      byTime.set(record.t, { ...record });
    }
  }
  const cutoff = options.nowMs - retainDays * 86_400_000;
  let records = [...byTime.values()].filter((r) => Date.parse(r.t) >= cutoff);
  records.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  if (records.length > ACTIVITY_ARCHIVE_MAX_RECORDS) {
    records = records.slice(records.length - ACTIVITY_ARCHIVE_MAX_RECORDS);
  }
  const primaryTimes = new Set(primary.records.map((r) => r.t));
  const added = records.some((r) => !primaryTimes.has(r.t));
  const replaced = records.some((r) => {
    const current = primary.records.find((item) => item.t === r.t);
    return current !== undefined && JSON.stringify(current) !== JSON.stringify(r);
  });
  const changed =
    JSON.stringify(primary.records) !== JSON.stringify(records) || primary.retainedDays !== retainDays;
  if (!changed) return { archive: primary, changed: false, added: false, replaced: false };
  return {
    archive: {
      schema: ACTIVITY_ARCHIVE_SCHEMA,
      updatedAt: new Date(options.nowMs).toISOString(),
      retainedDays: retainDays,
      records,
    },
    changed: true,
    added,
    replaced,
  };
}

export function serializeActivityArchive(archive: ActivityArchive): string {
  return `${JSON.stringify(archive)}\n`;
}

/** Fetch and parse the public archive file; 404 means the archive has not started yet. */
export async function fetchActivityArchive(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ActivityArchiveFetchResult> {
  try {
    const response = await fetchImpl(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
    if (response.status === 404) return { archive: null, error: null, unavailable: true };
    if (!response.ok) {
      return { archive: null, error: `Aktivitätsarchiv nicht erreichbar (HTTP ${response.status}).`, unavailable: false };
    }
    return { archive: parseActivityArchive(await response.text()), error: null, unavailable: false };
  } catch (error) {
    return {
      archive: null,
      error:
        error instanceof Error && error.name === "TimeoutError"
          ? "Aktivitätsarchiv nicht erreichbar (Zeitüberschreitung)."
          : error instanceof Error
            ? `Aktivitätsarchiv nicht erreichbar: ${error.message}`
            : "Aktivitätsarchiv nicht erreichbar.",
      unavailable: false,
    };
  }
}
