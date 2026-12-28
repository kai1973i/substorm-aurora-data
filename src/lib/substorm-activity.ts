/**
 * Live wiring and status builder for the experimental |AL| activity forecast (30/60 min).
 *
 * Reuses the 1-minute raw rows selected by the v5 onset data path (`live.onset.data`),
 * including marked IMAP-Auffüllung (backup) and ACE last resort, the same causal
 * L1 -> Earth shift and the same 99-feature pipeline.
 * Values in nT are only emitted when the same minimum input quality is met: >= 50 % raw
 * coverage in the 120-minute window and >= 50 % valid IMF and plasma minutes. No value is
 * emitted when the newest active observation is older than 15 minutes relative to `nowMs`.
 *
 * The issue time is always the newest active observation minute + 1 minute, never the
 * browser clock. This is an experimental model: no alarm, no quick status and no replacement
 * for the main model or the auroral oval. The test window 2026-11-01..2027-10-31 stays locked.
 */

import {
  ONSET_FEATURE_COLUMNS,
  ONSET_HISTORY_MINUTES,
  computeOnsetFeatures,
  extractOnsetInputContext,
  shiftL1RowsToEarth,
  type OnsetFeatureQuality,
  type OnsetInputContext,
} from "./substorm-onset-features.ts";
import {
  ONSET_MAX_DATA_AGE_MINUTES,
  ONSET_MIN_COVERAGE,
  type OnsetLiveData,
  type OnsetLiveDataResult,
  type OnsetModelLoadState,
  type SubstormOnsetQuality,
} from "./substorm-onset.ts";
import {
  ACTIVITY_HORIZONS,
  ACTIVITY_MODEL_NAMES,
  loadActivityModels,
  predictActivityModels,
  type ActivityModelPredictions,
  type ActivityModelSet,
} from "./substorm-activity-models.ts";
import { buildActivityWatch, type ActivityWatch } from "./substorm-activity-watch.ts";

const MINUTE_MS = 60_000;

export const ACTIVITY_MODEL_NOTE =
  "Experimentelles Aktivitätsmodell (LightGBM, H=30/60 min) · Ziel |AL| = max(0, −Mittel(AL)) über je 5 Minuten ab t+H, Ziel nur aus AL/AE · 99 Features wie v5-Onset (120-min-Basis, 360-min-Kontext) · Varianten tweedie15 (Mittel) und quantile75_full (oberes Quartil, α = 0,75) · H=60-Mittel mit oberer Hinge-Tail-Abbildung p_cal = p + 0,7826·max(0, p − 200 nT) (monoton, ohne 0-Klemmung) · 5-min-UTC-Training, 1-min-Live-Eingaben (Live-Domäne mit archiviertem SWPC-ACE gegen OMNI geprüft: 99,99 % Gates, 76,4 % Rohabdeckung, Merkmalskorrelation Median 0,883; ohne SOLAR-1-Historie) · vierstufige experimentelle Anzeige auf Basis des H=60-Mittels (Grün unter 200, Gelb 200 bis unter 300, Orange 300 bis unter 500, Rot ab 500 nT, Farbe nie ohne Text und Wert) · kein amtlicher Alarm; optionale lokale Hinweise (Standard aus, kein Push, Mindeststufe wählbar, Standard Orange, höchstens einmal je Stufe und Episode, Rücksetzen unter 180 nT) · Testfenster 2026-11 bis 2027-10 gesperrt und nicht ausgewertet.";

export const ACTIVITY_METHOD_NOTE =
  "Aktivitätsprognose (experimentell) · 30/60 min · Werte in nT, keine Wahrscheinlichkeit, kein amtlicher Alarm, keine Aussage zu Polarlichtsichtbarkeit · vierstufige Anzeige auf Basis des H=60-Mittels (Grün unter 200, Gelb 200 bis unter 300, Orange 300 bis unter 500, Rot ab 500 nT) · optionale lokale Hinweise (Standard aus, kein Push; Mindeststufe wählbar, Standard Orange; höchstens einmal je Stufe und Episode; Rücksetzen unter 180 nT) · keine Aussage bei Datenalter > 15 min oder Abdeckung < 50 % · Ausgabezeit = jüngste aktive Beobachtungsminute + 1 min (Erdzeit), nie Browseruhr · Erdzeit kausal aus L1: floor_minute(obs + 1.410.000 km / speed), Zeilen mit speed außerhalb 150–2200 km/s oder Lag > 180 min entfallen · Quelle SOLAR-1 primär, IMAP-Backup füllt Lücken von SOLAR-1 (gekennzeichnet), ACE als letzter Rückfall; je Minute genau eine Quelle; DSCOVR nie verwendet.";

export type ActivityForecastStatusKind =
  | "loading"
  | "model_error"
  | "data_error"
  | "stale"
  | "incomplete"
  | "ok";

export type ActivityForecastQuality = SubstormOnsetQuality;

export interface ActivityForecastInput {
  data: OnsetLiveData | null;
  dataError?: string | null;
  models?: ActivityModelSet | null;
  modelState?: OnsetModelLoadState;
  /** Evaluation time (UTC ms) for the data-age check; defaults to Date.now(). */
  nowMs?: number;
}

export interface ActivityForecastStatus {
  status: ActivityForecastStatusKind;
  issueMs: number | null;
  /** Age of the newest raw observation of the active source, in minutes rounded up. */
  dataAgeMinutes: number | null;
  headline: string;
  detail: string;
  historyMinutes: typeof ONSET_HISTORY_MINUTES;
  horizons: typeof ACTIVITY_HORIZONS;
  modelNames: typeof ACTIVITY_MODEL_NAMES;
  featureCount: typeof ONSET_FEATURE_COLUMNS.length;
  /** Present only when status === 'ok'. */
  predictions: ActivityModelPredictions | null;
  quality: ActivityForecastQuality | null;
  /** Quality/drift watch hints; never changes or hides values. */
  watch: ActivityWatch;
  inputsContext: OnsetInputContext | null;
  inputsText: string;
  modelNote: string;
  methodNote: string;
  source: string | null;
  fallbackUsed: boolean;
  imapBackupUsed?: boolean;
  aceBackupUsed?: boolean;
  imapBackupRows?: number;
  aceBackupRows?: number;
}

function issueForReference(referenceMs: number): number {
  return Math.floor(referenceMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
}

function percent(value: number): string {
  if (!Number.isFinite(value)) return "–";
  return `${(value * 100).toLocaleString("de-DE", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })} %`;
}

type QualityLike = Pick<
  OnsetFeatureQuality,
  "rawCoverage120" | "imfValidFrac120" | "plasmaValidFrac120"
>;

function incompleteDetail(quality: QualityLike): string {
  const missing: string[] = [];
  if (!Number.isFinite(quality.rawCoverage120) || quality.rawCoverage120 < ONSET_MIN_COVERAGE) {
    missing.push(`Rohabdeckung 120 min ${percent(quality.rawCoverage120)} (< 50 %)`);
  }
  if (!Number.isFinite(quality.imfValidFrac120) || quality.imfValidFrac120 < ONSET_MIN_COVERAGE) {
    missing.push(`IMF gültig ${percent(quality.imfValidFrac120)} (< 50 %)`);
  }
  if (!Number.isFinite(quality.plasmaValidFrac120) || quality.plasmaValidFrac120 < ONSET_MIN_COVERAGE) {
    missing.push(`Plasma gültig ${percent(quality.plasmaValidFrac120)} (< 50 %)`);
  }
  return `Keine Aussage – Eingaben unvollständig: ${missing.join(" · ")}. Benötigt werden 120 Minuten Erdzeit im 1-Minuten-Raster vor der Ausgabezeit mit mindestens 50 % Abdeckung und mindestens 50 % gültigen IMF- bzw. Plasma-Minuten; Lücken ≤ 5 min werden kausal vorwärts gefüllt, offene Randlücken nicht.`;
}

function qualityFromFeatures(quality: OnsetFeatureQuality): ActivityForecastQuality {
  return {
    issueMs: quality.issueMs,
    lastEarthMinuteMs: quality.lastEarthMinuteMs,
    tailGapMinutes: quality.tailGapMinutes,
    rawRowsIn120minWindow: quality.rawRowsIn120minWindow,
    rawCoverage120: quality.rawCoverage120,
    imfValidFrac120: quality.imfValidFrac120,
    plasmaValidFrac120: quality.plasmaValidFrac120,
    imfFilledFrac120: quality.imfFilledFrac120,
    plasmaFilledFrac120: quality.plasmaFilledFrac120,
    newellCov120: quality.newellCov120,
    vbsCov120: quality.vbsCov120,
  };
}

function inputsTextFor(quality: ActivityForecastQuality | null): string {
  if (!quality) {
    return "99 Features · 120-min-Basis / 360-min-Kontext in Erdzeit · 8 Live-Kanäle (Bt, Bx, By, Bz, speed, vx GSE, density, temperature).";
  }
  return `99 Features · 120-min-Basis / 360-min-Kontext in Erdzeit · ${quality.rawRowsIn120minWindow}/120 Erdzeit-Minuten · IMF gültig ${percent(quality.imfValidFrac120)}, Plasma gültig ${percent(quality.plasmaValidFrac120)} · gefüllt IMF ${percent(quality.imfFilledFrac120)} / Plasma ${percent(quality.plasmaFilledFrac120)} · Randlücke ${quality.tailGapMinutes ?? 0} min.`;
}

/** Build the experimental activity tile status. Pure and deterministic. */
export function buildActivityForecastStatus(
  input: ActivityForecastInput,
): ActivityForecastStatus {
  const data = input.data;
  const nowMs = input.nowMs ?? Date.now();
  const issueMs = data ? issueForReference(data.referenceMs) : null;
  const ageMs = data ? nowMs - data.referenceMs : null;
  const dataAgeMinutes =
    ageMs === null ? null : Math.max(0, Math.ceil(ageMs / MINUTE_MS));
  const base: Omit<
    ActivityForecastStatus,
    "status" | "headline" | "detail" | "predictions" | "quality" | "inputsText"
  > = {
    issueMs,
    inputsContext: null,
    watch: { level: "ok", flags: [] },
    dataAgeMinutes,
    historyMinutes: ONSET_HISTORY_MINUTES,
    horizons: ACTIVITY_HORIZONS,
    modelNames: ACTIVITY_MODEL_NAMES,
    featureCount: ONSET_FEATURE_COLUMNS.length,
    modelNote: ACTIVITY_MODEL_NOTE,
    methodNote: ACTIVITY_METHOD_NOTE,
    source: data?.source ?? null,
    fallbackUsed: data?.fallbackUsed ?? false,
    imapBackupUsed: data?.imapBackupUsed ?? false,
    aceBackupUsed: data?.aceBackupUsed ?? false,
    imapBackupRows: data?.imapBackupRows ?? 0,
    aceBackupRows: data?.aceBackupRows ?? 0,
  };

  const modelState: OnsetModelLoadState =
    input.modelState ?? (input.models ? "ready" : "loading");
  if (modelState === "error" || (modelState === "ready" && !input.models)) {
    return {
      ...base,
      status: "model_error",
      headline: "Keine Aussage – Modell nicht geladen",
      detail:
        "Die vier experimentellen Aktivitätsmodelle (LightGBM für 30/60 min, Mittel und oberes Quartil) konnten nicht geladen werden. Es werden keine Werte berechnet; bitte Verbindung prüfen und erneut laden.",
      predictions: null,
      quality: null,
      inputsText:
        "99 Features · 120-min-Basis / 360-min-Kontext in Erdzeit · Modellgewichte unter public/models/activity/ nicht erreichbar.",
    };
  }
  if (modelState === "loading" || !input.models) {
    return {
      ...base,
      status: "loading",
      headline: "Modell wird geladen …",
      detail:
        "Die vier experimentellen Aktivitätsmodelle (LightGBM, je 30/60 min: Mittel und oberes Quartil) werden geladen; die Kachel berechnet danach automatisch die nT-Werte.",
      predictions: null,
      quality: null,
      inputsText: "99 Features · 120-min-Basis / 360-min-Kontext in Erdzeit · LightGBM · 4 Booster.",
    };
  }
  if (!data) {
    return {
      ...base,
      status: "data_error",
      headline: "Keine Aussage – Live-Daten nicht verfügbar",
      detail:
        input.dataError ??
        "Es liegen keine nutzbaren SWPC-Rohdaten der aktiven Quelle vor. Es werden keine Aktivitätswerte berechnet.",
      predictions: null,
      quality: null,
      inputsText: inputsTextFor(null),
    };
  }

  // Stale raw feed: age check runs before shifting/features, so no value can leak.
  if (nowMs - data.referenceMs > ONSET_MAX_DATA_AGE_MINUTES * MINUTE_MS) {
    const age = dataAgeMinutes as number;
    return {
      ...base,
      status: "stale",
      headline: "Keine Aussage – SWPC-Daten veraltet",
      detail: `Die jüngste als aktiv markierte SWPC-Beobachtung der Quelle ${data.source} ist ${age} min alt (Grenze ${ONSET_MAX_DATA_AGE_MINUTES} min). Deshalb werden keine Aktivitätswerte berechnet; bitte die Daten aktualisieren.`,
      predictions: null,
      quality: null,
      inputsText: `Keine Aussage bei einem Datenalter über ${ONSET_MAX_DATA_AGE_MINUTES} Minuten · jüngste Rohbeobachtung ${new Date(data.referenceMs).toISOString()} UTC · geprüft ${new Date(nowMs).toISOString()} UTC.`,
    };
  }

  const issue = issueMs as number;
  const shifted = shiftL1RowsToEarth(data.rawRows);
  const featureResult = computeOnsetFeatures(shifted.rows, issue);
  if (!featureResult) {
    const emptyQuality: ActivityForecastQuality = {
      issueMs: issue,
      lastEarthMinuteMs: null,
      tailGapMinutes: null,
      rawRowsIn120minWindow: 0,
      rawCoverage120: 0,
      imfValidFrac120: Number.NaN,
      plasmaValidFrac120: Number.NaN,
      imfFilledFrac120: Number.NaN,
      plasmaFilledFrac120: Number.NaN,
      newellCov120: Number.NaN,
      vbsCov120: Number.NaN,
    };
    return {
      ...base,
      status: "incomplete",
      headline: "Keine Aussage – Eingaben unvollständig",
      detail: `Keine Aussage – Eingaben unvollständig: Nach der kausalen L1-Verschiebung liegen im Fenster [${ONSET_HISTORY_MINUTES} min vor der Ausgabezeit, Ausgabezeit) keine Erdzeit-Minuten vor. Geprüft wurden ${data.rawRows.length} Rohzeilen, ${shifted.meta.rowsDroppedMissingSpeed} ohne Geschwindigkeit, ${shifted.meta.rowsDroppedSpeedOutOfRange} mit Geschwindigkeit außerhalb 150–2200 km/s, ${shifted.meta.rowsDroppedLagTooLong} mit Lag > 180 min.`,
      predictions: null,
      quality: emptyQuality,
      inputsText: inputsTextFor(emptyQuality),
    };
  }

  const inputsContext = extractOnsetInputContext(featureResult.features);
  const quality = qualityFromFeatures(featureResult.quality);
  const coverageOk =
    Number.isFinite(quality.rawCoverage120) &&
    quality.rawCoverage120 >= ONSET_MIN_COVERAGE &&
    Number.isFinite(quality.imfValidFrac120) &&
    quality.imfValidFrac120 >= ONSET_MIN_COVERAGE &&
    Number.isFinite(quality.plasmaValidFrac120) &&
    quality.plasmaValidFrac120 >= ONSET_MIN_COVERAGE;
  if (!coverageOk) {
    return {
      ...base,
      status: "incomplete",
      headline: "Keine Aussage – Eingaben unvollständig",
      detail: incompleteDetail(quality),
      predictions: null,
      quality,
      inputsContext,
      inputsText: inputsTextFor(quality),
    };
  }

  const predictions = predictActivityModels(input.models, featureResult.features);
  return {
    ...base,
    inputsContext,
    watch: buildActivityWatch({
      source: base.source,
      fallbackUsed: base.fallbackUsed,
      imapBackupUsed: base.imapBackupUsed,
      aceBackupUsed: base.aceBackupUsed,
      quality,
    }),
    status: "ok",
    headline: "Aktivitätsprognose für 30/60 min",
    detail: `Berechnet für Ausgabezeit ${new Date(issue).toISOString()} UTC (Erdzeit) aus 99 Features; jüngste Erdzeit-Minute ${new Date(quality.lastEarthMinuteMs as number).toISOString()} UTC, Randlücke ${quality.tailGapMinutes} min. Ausgabezeit = jüngste aktive Beobachtungsminute + 1 min, nicht die Browseruhr.`,
    predictions,
    quality,
    inputsText: inputsTextFor(quality),
  };
}

/* -------------------------------------------------------------------------- */
/* Model loading (cached per page load, retried after an error)                */
/* -------------------------------------------------------------------------- */

let modelsPromise: Promise<ActivityModelSet> | null = null;

/** Fetch and parse the manifest and four boosters once; a failed load can be retried. */
export function loadActivityForecastModels(baseUrl: string): Promise<ActivityModelSet> {
  if (!modelsPromise) {
    modelsPromise = loadActivityModels(baseUrl).catch((error: unknown) => {
      modelsPromise = null;
      throw error;
    });
  }
  return modelsPromise;
}

export type { ActivityModelPredictions, ActivityModelSet } from "./substorm-activity-models.ts";
export { ACTIVITY_HORIZONS, ACTIVITY_MODEL_NAMES, ACTIVITY_MODEL_LABELS } from "./substorm-activity-models.ts";
export type { OnsetLiveDataResult };
