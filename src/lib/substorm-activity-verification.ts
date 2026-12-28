/**
 * Delayed verification of archived activity forecasts against OMNI 1-minute AL/AE.
 *
 * The locked test window [2026-11-01T00:00:00Z, 2027-11-01T00:00:00Z) is never loaded or
 * evaluated. Records inside that window are excluded before any OMNI request. The target
 * is `al_abs_5m = max(0, -mean(AL over [t+H, t+H+5 min)))`; AE in the same window is
 * reported as context only.
 */
import {
  ACTIVITY_ARCHIVE_SERIES,
  type ActivityArchiveRecord,
} from "./substorm-activity-archive.ts";
import { HOLDOUT_END_MS, HOLDOUT_START_MS } from "./holdout-guard.ts";

export const ACTIVITY_VERIFICATION_SCHEMA = "activity-verification/1";
export const ACTIVITY_TEST_START_MS = HOLDOUT_START_MS;
export const ACTIVITY_TEST_END_MS = HOLDOUT_END_MS;
export const ACTIVITY_TOP_DECILE_THRESHOLD_NT = 299.8;

export interface ActivityVerifyMetrics {
  n: number;
  obs_mean_nt: number;
  pred_mean_nt: number;
  bias_nt: number;
  bias_fraction: number;
  mae_nt: number;
  rmse_nt: number;
  pearson_r: number | null;
  top_decile_n: number;
  top_decile_bias_nt: number | null;
  top_decile_bias_fraction: number | null;
}

export interface ActivityVerifyPeriod {
  all: ActivityVerifyMetrics | null;
  last7d: ActivityVerifyMetrics | null;
}

export interface ActivityVerification {
  schema: string;
  generatedAt: string;
  status: "no_archive" | "test_locked" | "ok" | "omni_unavailable";
  description: string;
  error: string | null;
  archive: {
    records: number;
    okRecords: number;
    evaluableRecords: number;
    firstIssue: string | null;
    lastIssue: string | null;
  } | null;
  testWindow: { start: string; end: string; locked: true };
  evaluatedPeriodUtc: [string, string] | null;
  aeMeanNt: number | null;
  metrics: Record<string, Record<string, ActivityVerifyPeriod>> | null;
}

export interface ActivityVerificationFetchResult {
  verification: ActivityVerification | null;
  error: string | null;
}

function isTestLockedRecord(record: ActivityArchiveRecord, horizon: number): boolean {
  const t = Date.parse(record.t);
  if (!Number.isFinite(t)) return true;
  // A forecast issued inside the lock is locked regardless of whether its target
  // horizon happens to extend across the exclusive end boundary.
  if (t >= ACTIVITY_TEST_START_MS && t < ACTIVITY_TEST_END_MS) return true;
  const targetStart = t + horizon * 60_000;
  const targetEnd = targetStart + 5 * 60_000;
  // Any overlap with the locked test window excludes the record before OMNI is read.
  return targetEnd > ACTIVITY_TEST_START_MS && targetStart < ACTIVITY_TEST_END_MS;
}

/**
 * Records safe to expose in archive metadata across every supported horizon.
 * Use the longest target window plus its five-minute observation interval so
 * summary counts and issue-time bounds cannot include locked outputs.
 */
export function activityMetadataRecords(
  records: readonly ActivityArchiveRecord[],
): ActivityArchiveRecord[] {
  return records.filter((record) => !isTestLockedRecord(record, 60));
}

/** Records that may be evaluated without touching the locked test window. */
export function evaluableActivityRecords(
  records: readonly ActivityArchiveRecord[],
  horizon: number,
): ActivityArchiveRecord[] {
  return records.filter(
    (record) => record.s === "ok" && record.v !== null && !isTestLockedRecord(record, horizon),
  );
}

function metricsFor(
  records: readonly ActivityArchiveRecord[],
  valuesByMinute: Map<number, number>,
  horizon: number,
  seriesIndex: number,
  topThreshold: number,
): { metrics: ActivityVerifyMetrics | null; aeMeanNt: number | null } {
  const obs: number[] = [];
  const pred: number[] = [];
  for (const record of records) {
    const t = Date.parse(record.t);
    const arr = t + horizon * 60_000;
    const alValues: number[] = [];
    let valid = true;
    for (let i = 0; i < 5; i++) {
      const value = valuesByMinute.get(arr + i * 60_000);
      if (value === undefined || !Number.isFinite(value)) {
        valid = false;
        break;
      }
      alValues.push(value);
    }
    const issued = record.v?.[seriesIndex];
    if (!valid || typeof issued !== "number" || !Number.isFinite(issued)) continue;
    obs.push(Math.max(0, -alValues.reduce((a, b) => a + b, 0) / 5));
    pred.push(issued);
  }
  if (obs.length === 0) return { metrics: null, aeMeanNt: null };
  const n = obs.length;
  const obsMean = obs.reduce((a, b) => a + b, 0) / n;
  const predMean = pred.reduce((a, b) => a + b, 0) / n;
  let se = 0;
  let sa = 0;
  let sb = 0;
  let sse = 0;
  let sae = 0;
  for (let i = 0; i < n; i++) {
    const dObs = obs[i] - obsMean;
    const dPred = pred[i] - predMean;
    se += (pred[i] - obs[i]) ** 2;
    sa += dObs ** 2;
    sb += dPred ** 2;
    sse += dObs * dPred;
    sae += Math.abs(pred[i] - obs[i]);
  }
  const topIdx = obs.map((y, i) => (y >= topThreshold ? i : -1)).filter((i) => i >= 0);
  const topObs = topIdx.reduce((sum, i) => sum + obs[i], 0);
  const topPred = topIdx.reduce((sum, i) => sum + pred[i], 0);
  return {
    metrics: {
      n,
      obs_mean_nt: Math.round(obsMean * 100) / 100,
      pred_mean_nt: Math.round(predMean * 100) / 100,
      bias_nt: Math.round((predMean - obsMean) * 100) / 100,
      bias_fraction: obsMean > 0 ? Math.round(((predMean - obsMean) / obsMean) * 10000) / 10000 : 0,
      mae_nt: Math.round((sae / n) * 100) / 100,
      rmse_nt: Math.round(Math.sqrt(se / n) * 100) / 100,
      pearson_r: sa > 0 && sb > 0 ? Math.round((sse / Math.sqrt(sa * sb)) * 10000) / 10000 : null,
      top_decile_n: topIdx.length,
      top_decile_bias_nt:
        topIdx.length > 0 ? Math.round(((topPred - topObs) / topIdx.length) * 100) / 100 : null,
      top_decile_bias_fraction:
        topIdx.length > 0 && topObs > 0
          ? Math.round(((topPred - topObs) / topObs) * 10000) / 10000
          : null,
    },
    aeMeanNt: null,
  };
}

/**
 * Evaluate archived forecasts against 1-minute AL values (keyed by UTC minute ms).
 * AE is optional context and only averaged when supplied.
 */
export function evaluateActivityArchive(input: {
  records: readonly ActivityArchiveRecord[];
  alByMinute: Map<number, number>;
  aeByMinute?: Map<number, number>;
  generatedAt: string;
  topThreshold?: number;
}): ActivityVerification {
  const { records, alByMinute, generatedAt } = input;
  const topThreshold = input.topThreshold ?? ACTIVITY_TOP_DECILE_THRESHOLD_NT;
  const metadataRecords = activityMetadataRecords(records).sort(
    (a, b) => Date.parse(a.t) - Date.parse(b.t),
  );
  const metadataOkRecords = metadataRecords.filter((r) => r.s === "ok" && r.v !== null);
  const okRecords = records.filter((r) => r.s === "ok" && r.v !== null);
  const base: ActivityVerification = {
    schema: ACTIVITY_VERIFICATION_SCHEMA,
    generatedAt,
    status: "no_archive",
    description: "Verzögerte Prüfung der archivierten Aktivitätsprognosen gegen OMNI-AL/AE.",
    error: null,
    archive: {
      records: metadataRecords.length,
      okRecords: metadataOkRecords.length,
      evaluableRecords: 0,
      firstIssue: metadataOkRecords[0]?.t ?? null,
      lastIssue: metadataOkRecords[metadataOkRecords.length - 1]?.t ?? null,
    },
    testWindow: {
      start: new Date(ACTIVITY_TEST_START_MS).toISOString(),
      end: new Date(ACTIVITY_TEST_END_MS).toISOString(),
      locked: true,
    },
    evaluatedPeriodUtc: null,
    aeMeanNt: null,
    metrics: null,
  };
  if (okRecords.length === 0) return base;

  const evaluableByHorizon = {
    "30": evaluableActivityRecords(okRecords, 30),
    "60": evaluableActivityRecords(okRecords, 60),
  };
  const evaluable = [...evaluableByHorizon["30"], ...evaluableByHorizon["60"]];
  base.archive!.evaluableRecords = evaluable.length;
  if (evaluable.length === 0) {
    base.status = "test_locked";
    base.description =
      "Das Aktivitätsarchiv enthält bisher nur Ausgaben im gesperrten Testfenster 2026-11-01 bis 2027-10-31. Eine Prüfung gegen AL/AE findet nicht statt; es wurden keine OMNI-Testdaten geladen.";
    return base;
  }

  const maxT = Math.max(...evaluable.map((r) => Date.parse(r.t)));
  const cutoff = maxT - 7 * 86_400_000;
  const metrics: Record<string, Record<string, ActivityVerifyPeriod>> = { "30": {}, "60": {} };
  let aeSum = 0;
  let aeCount = 0;
  for (const series of ACTIVITY_ARCHIVE_SERIES) {
    const horizonKey = String(series.horizon);
    const allowed = evaluableByHorizon[horizonKey as "30" | "60"];
    const all = metricsFor(allowed, alByMinute, series.horizon, series.index, topThreshold);
    const recent = allowed.filter((r) => Date.parse(r.t) >= cutoff);
    const last7 = metricsFor(recent, alByMinute, series.horizon, series.index, topThreshold);
    metrics[horizonKey][series.key] = { all: all.metrics, last7d: last7.metrics };
    if (series.key === "h60_tweedie15" && input.aeByMinute) {
      for (const record of allowed) {
        const arr = Date.parse(record.t) + series.horizon * 60_000;
        let sum = 0;
        let valid = true;
        for (let i = 0; i < 5; i++) {
          const v = input.aeByMinute.get(arr + i * 60_000);
          if (v === undefined || !Number.isFinite(v)) {
            valid = false;
            break;
          }
          sum += v;
        }
        if (valid) {
          aeSum += sum / 5;
          aeCount += 1;
        }
      }
    }
  }
  base.status = "ok";
  base.metrics = metrics;
  base.aeMeanNt = aeCount > 0 ? Math.round((aeSum / aeCount) * 100) / 100 : null;
  const firstT = Math.min(...evaluable.map((r) => Date.parse(r.t)));
  base.evaluatedPeriodUtc = [new Date(firstT).toISOString(), new Date(maxT).toISOString()];
  base.description =
    "Verzögerte Prüfung der archivierten Aktivitätsprognosen gegen OMNI-AL (Ziel |AL|) mit AE als Kontext. Das gesperrte Testfenster ist ausgeschlossen.";
  return base;
}

export function emptyActivityVerification(input: {
  generatedAt: string;
  status: "no_archive" | "test_locked" | "omni_unavailable";
  description: string;
  error: string | null;
}): ActivityVerification {
  return {
    schema: ACTIVITY_VERIFICATION_SCHEMA,
    generatedAt: input.generatedAt,
    status: input.status,
    description: input.description,
    error: input.error,
    archive: null,
    testWindow: {
      start: new Date(ACTIVITY_TEST_START_MS).toISOString(),
      end: new Date(ACTIVITY_TEST_END_MS).toISOString(),
      locked: true,
    },
    evaluatedPeriodUtc: null,
    aeMeanNt: null,
    metrics: null,
  };
}

export function parseActivityVerification(input: unknown): ActivityVerification {
  const raw = typeof input === "string" ? (JSON.parse(input) as unknown) : input;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Aktivitätsprüfung ist kein JSON-Objekt.");
  }
  const value = raw as Record<string, unknown>;
  if (value.schema !== ACTIVITY_VERIFICATION_SCHEMA) {
    throw new Error(`Aktivitätsprüfungsschema ${String(value.schema)} wird nicht unterstützt.`);
  }
  const allowed = new Set(["no_archive", "test_locked", "ok", "omni_unavailable"]);
  if (typeof value.status !== "string" || !allowed.has(value.status)) {
    throw new Error("Aktivitätsprüfung: Status ungültig.");
  }
  if (typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt))) {
    throw new Error("Aktivitätsprüfung: generatedAt ungültig.");
  }
  return value as unknown as ActivityVerification;
}

/** Fetch the static verification file from the deployed site. */
export async function fetchActivityVerification(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ActivityVerificationFetchResult> {
  try {
    const response = await fetchImpl(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
    if (response.status === 404) return { verification: null, error: null };
    if (!response.ok) {
      return { verification: null, error: `Aktivitätsprüfung nicht erreichbar (HTTP ${response.status}).` };
    }
    return { verification: parseActivityVerification(await response.json()), error: null };
  } catch (error) {
    return {
      verification: null,
      error:
        error instanceof Error
          ? `Aktivitätsprüfung nicht erreichbar: ${error.message}`
          : "Aktivitätsprüfung nicht erreichbar.",
    };
  }
}
