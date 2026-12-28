/**
 * Experimental |AL| activity models for H=30 and H=60 minutes.
 *
 * Four frozen LightGBM text models (two horizons x two variants: `tweedie15` mean and
 * `quantile75_full` upper quartile) use the same 99 causal v2 features and order as the
 * v5 onset models. The browser loads `public/models/activity/live_models.json` and the
 * boosters at runtime and evaluates them without WebAssembly or a backend.
 *
 * Link functions:
 *   - `tweedie15`: LightGBM raw margin -> exp(raw), clamped to >= 0 nT. For H=60 only, the
 *     shipped monotone upper hinge tail map is then applied:
 *     `p_cal = p_tweedie15 + beta * max(0, p_tweedie15 - threshold_nt)` (threshold 200 nT,
 *     beta = 0.78256757; no zero clipping). H=30 `tweedie15` and both `quantile75_full`
 *     horizons remain without a tail map.
 *   - `quantile75_full`: LightGBM raw margin is already in nT (identity link), clamped to >= 0.
 *
 * No baseline model is shipped. The test window 2026-11-01 to 2027-10-31 is locked and is
 * not evaluated in the app.
 */

import { ONSET_FEATURE_COLUMNS } from "./substorm-onset-features.ts";
import {
  evaluateLightGbm,
  parseLightGbmModel,
  type LightGbmBooster,
} from "./substorm-onset-models.ts";

export const ACTIVITY_HORIZONS = [30, 60] as const;
export type ActivityHorizon = (typeof ACTIVITY_HORIZONS)[number];
export const ACTIVITY_MODEL_NAMES = ["tweedie15", "quantile75_full"] as const;
export type ActivityModelName = (typeof ACTIVITY_MODEL_NAMES)[number];

export const ACTIVITY_MODEL_LABELS: Readonly<Record<ActivityModelName, string>> = {
  tweedie15: "Mittel",
  quantile75_full: "oberes Quartil",
};

export const ACTIVITY_MODEL_MANIFEST_SCHEMA = "activity_horizon_live_models_v2";
export const ACTIVITY_TAIL_MAP_FORMULA =
  "p_cal = p_tweedie15 + beta * max(0, p_tweedie15 - threshold_nt)";

/** Shipped H=60 tail map: monotone upper hinge, no zero clipping. */
export interface ActivityTailMap {
  horizon_minutes: 60;
  model_name: "tweedie15";
  formula: string;
  threshold_nt: number;
  beta: number;
  target_top_decile_bias_fraction: number;
  calibration_period_utc: string[];
  monotone: boolean;
  zero_clipped_rows: number;
}

export interface ActivityLiveDomainModelMetrics {
  live: ActivityMetrics;
  omni: ActivityMetrics;
}

/** Aggregated live-domain check (archived SWPC ACE 1-min vs. OMNI, development dates only). */
export interface ActivityLiveDomain {
  status: string;
  verdict: string;
  source: string;
  period_utc: string[];
  rows_evaluated: number;
  coverage_gate_pass_fraction: number;
  feature_corr_median: number;
  raw_coverage_120_mean: number;
  models: Record<string, ActivityLiveDomainModelMetrics>;
}

export interface ActivityModelManifest {
  schema: string;
  experimental: boolean;
  phase: string;
  model_names: ActivityModelName[];
  horizons_minutes: number[];
  feature_columns: string[];
  n_features: number;
  tail_map: ActivityTailMap;
  test_window: {
    start: string;
    end_exclusive: string;
    status: string;
    evaluated: boolean;
  };
  evaluation: {
    top_decile_threshold_train_p90_nt: number;
    top_1pct_threshold_train_p99_nt: number;
    validation_2025: { rows: number; period_utc: string[] };
    calibration_window: { rows: number; period_utc: string[]; note?: string };
    live_domain: ActivityLiveDomain;
    models: Record<
      ActivityModelName,
      Record<
        string,
        {
          validation_2025: ActivityMetrics;
          calibration_window: ActivityMetrics;
        }
      >
    >;
  };
  models: Record<
    ActivityModelName,
    {
      label: string;
      objective: string;
      transform: string;
      tweedie_variance_power?: number;
      quantile_alpha?: number;
      description: string;
      horizons: Record<
        string,
        { model_file: string; best_iteration: number }
      >;
    }
  >;
  files: Array<{
    path: string;
    bytes: number;
    sha256: string;
    horizon_minutes: number;
    model_name: string;
  }>;
  [key: string]: unknown;
}

export interface ActivityMetrics {
  n: number;
  obs_mean_nt: number;
  bias_nt: number;
  bias_fraction: number;
  mae_nt: number;
  rmse_nt: number;
  pearson_r: number;
  top_decile_bias_nt: number;
  top_decile_bias_fraction: number;
  top_decile_mae_nt: number;
  top_decile_rmse_nt: number;
}

export interface ActivityModelSet {
  manifest: ActivityModelManifest;
  featureColumns: readonly string[];
  boosters: Record<ActivityHorizon, Record<ActivityModelName, LightGbmBooster>>;
}

export interface ActivityPrediction {
  /** Raw LightGBM margin (Tweedie: log scale; quantile: nT). */
  raw: number;
  /** Forecast in nT after link and clamp at 0, plus the H=60 tweedie15 tail map. */
  valueNt: number;
}

export type ActivityModelPredictions = Record<
  ActivityHorizon,
  Record<ActivityModelName, ActivityPrediction>
>;

const EXPECTED_TRANSFORMS: Readonly<Record<ActivityModelName, string>> = {
  tweedie15: "exp_clip0",
  quantile75_full: "clip0",
};
const EXPECTED_OBJECTIVES: Readonly<Record<ActivityModelName, string>> = {
  tweedie15: "tweedie",
  quantile75_full: "quantile",
};

function assertHorizon(value: number, context: string): ActivityHorizon {
  if (value !== 30 && value !== 60) {
    throw new Error(`${context}: unerwarteter Horizont ${value}.`);
  }
  return value;
}

function assertModelName(value: string, context: string): ActivityModelName {
  if (value !== "tweedie15" && value !== "quantile75_full") {
    throw new Error(`${context}: unerwartetes Aktivitätsmodell ${value}.`);
  }
  return value;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateMetrics(value: unknown, context: string): ActivityMetrics {
  if (!value || typeof value !== "object") {
    throw new Error(`${context}: Kennzahlen fehlen.`);
  }
  const raw = value as Record<string, unknown>;
  for (const key of [
    "n",
    "obs_mean_nt",
    "bias_nt",
    "bias_fraction",
    "mae_nt",
    "rmse_nt",
    "pearson_r",
    "top_decile_bias_nt",
    "top_decile_bias_fraction",
    "top_decile_mae_nt",
    "top_decile_rmse_nt",
  ] as const) {
    if (!isFiniteNumber(raw[key])) {
      throw new Error(`${context}: Kennzahl ${key} ist keine gültige Zahl.`);
    }
  }
  return raw as unknown as ActivityMetrics;
}

/**
 * Validate the experimental activity manifest: 99-feature contract, exact model/horizon
 * set (no baseline), the single shipped H=60 hinge tail map, supported links, the checked
 * live-domain summary and the locked test window.
 */
export function parseActivityManifest(
  text: string,
  expectedFeatureColumns: readonly string[] = ONSET_FEATURE_COLUMNS,
): ActivityModelManifest {
  let parsed: Partial<ActivityModelManifest> | null;
  try {
    parsed = JSON.parse(text) as Partial<ActivityModelManifest> | null;
  } catch {
    throw new Error("Aktivitätsmodell-Manifest ist kein gültiges JSON.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Aktivitätsmodell-Manifest ist kein JSON-Objekt.");
  }
  if (parsed.schema !== ACTIVITY_MODEL_MANIFEST_SCHEMA) {
    throw new Error(`Aktivitätsmodell-Manifest: unerwartetes Schema ${String(parsed.schema)}.`);
  }
  if (parsed.experimental !== true) {
    throw new Error("Aktivitätsmodell-Manifest: experimentelle Kennzeichnung fehlt.");
  }
  const featureColumns = parsed.feature_columns;
  if (!Array.isArray(featureColumns) || featureColumns.length !== expectedFeatureColumns.length) {
    throw new Error(`Aktivitätsmodell-Manifest: erwartet ${expectedFeatureColumns.length} Feature-Spalten.`);
  }
  for (let i = 0; i < expectedFeatureColumns.length; i++) {
    if (featureColumns[i] !== expectedFeatureColumns[i]) {
      throw new Error(
        `Aktivitätsmodell-Manifest: Feature ${i} ist ${String(featureColumns[i])}, erwartet ${expectedFeatureColumns[i]}.`,
      );
    }
  }
  if (parsed.n_features !== expectedFeatureColumns.length) {
    throw new Error("Aktivitätsmodell-Manifest: n_features passt nicht zur Featureliste.");
  }

  const modelNames = parsed.model_names;
  const horizons = parsed.horizons_minutes;
  if (!Array.isArray(modelNames) || !Array.isArray(horizons)) {
    throw new Error("Aktivitätsmodell-Manifest: model_names oder horizons_minutes fehlen.");
  }
  if (
    modelNames.length !== ACTIVITY_MODEL_NAMES.length ||
    ACTIVITY_MODEL_NAMES.some((name) => !modelNames.includes(name)) ||
    modelNames.some((name) => !ACTIVITY_MODEL_NAMES.includes(name as ActivityModelName))
  ) {
    throw new Error("Aktivitätsmodell-Manifest: unerwartete Modellliste (nur tweedie15 und quantile75_full).");
  }
  if (
    horizons.length !== ACTIVITY_HORIZONS.length ||
    ACTIVITY_HORIZONS.some((h) => !horizons.includes(h)) ||
    horizons.some((h) => h !== 30 && h !== 60)
  ) {
    throw new Error("Aktivitätsmodell-Manifest: unerwartete Horizontliste (nur 30 und 60 min).");
  }

  const testWindow = parsed.test_window;
  if (
    !testWindow ||
    testWindow.start !== "2026-11-01T00:00:00Z" ||
    testWindow.end_exclusive !== "2027-11-01T00:00:00Z" ||
    testWindow.status !== "locked" ||
    testWindow.evaluated !== false
  ) {
    throw new Error("Aktivitätsmodell-Manifest: Testfenster 2026-11 bis 2027-10 muss gesperrt und unausgewertet sein.");
  }

  const models = parsed.models;
  if (!models || typeof models !== "object") {
    throw new Error("Aktivitätsmodell-Manifest: models fehlt.");
  }
  const actualModelKeys = Object.keys(models).sort();
  if (
    actualModelKeys.length !== ACTIVITY_MODEL_NAMES.length ||
    [...ACTIVITY_MODEL_NAMES].sort().some((name, i) => actualModelKeys[i] !== name)
  ) {
    throw new Error("Aktivitätsmodell-Manifest: models enthält unerwartete Einträge.");
  }

  const expectedFiles = new Map<string, { horizon: ActivityHorizon; model: ActivityModelName }>();
  for (const modelName of ACTIVITY_MODEL_NAMES) {
    const model = models[modelName];
    if (!model || typeof model !== "object") {
      throw new Error(`Aktivitätsmodell-Manifest: Modell ${modelName} fehlt.`);
    }
    if (model.transform !== EXPECTED_TRANSFORMS[modelName]) {
      throw new Error(
        `Aktivitätsmodell-Manifest: ${modelName} verlangt Transform ${EXPECTED_TRANSFORMS[modelName]}, gefunden ${String(model.transform)}.`,
      );
    }
    if (model.objective !== EXPECTED_OBJECTIVES[modelName]) {
      throw new Error(`Aktivitätsmodell-Manifest: ${modelName} hat unerwartetes Objective ${String(model.objective)}.`);
    }
    if (modelName === "tweedie15" && model.tweedie_variance_power !== 1.5) {
      throw new Error("Aktivitätsmodell-Manifest: tweedie15 braucht variance_power 1.5.");
    }
    if (modelName === "quantile75_full" && model.quantile_alpha !== 0.75) {
      throw new Error("Aktivitätsmodell-Manifest: quantile75_full braucht alpha 0.75.");
    }
    for (const horizon of ACTIVITY_HORIZONS) {
      const entry = model.horizons?.[String(horizon)];
      if (!entry || typeof entry.model_file !== "string" || entry.model_file.trim() === "") {
        throw new Error(`Aktivitätsmodell-Manifest: ${modelName}/h${horizon} unvollständig.`);
      }
      if (!Number.isInteger(entry.best_iteration) || entry.best_iteration <= 0) {
        throw new Error(`Aktivitätsmodell-Manifest: ${modelName}/h${horizon} best_iteration ungültig.`);
      }
      if (expectedFiles.has(entry.model_file)) {
        throw new Error(`Aktivitätsmodell-Manifest: Modelltext ${entry.model_file} doppelt verwendet.`);
      }
      expectedFiles.set(entry.model_file, { horizon, model: modelName });
    }
  }

  const files = parsed.files;
  if (!Array.isArray(files) || files.length !== expectedFiles.size) {
    throw new Error("Aktivitätsmodell-Manifest: files passt nicht zu den vier Modelltexten.");
  }
  const seenFiles = new Set<string>();
  for (const file of files) {
    if (
      !file ||
      typeof file.path !== "string" ||
      !Number.isFinite(file.bytes) ||
      file.bytes <= 0 ||
      typeof file.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(file.sha256)
    ) {
      throw new Error("Aktivitätsmodell-Manifest: files-Eintrag unvollständig.");
    }
    const expected = expectedFiles.get(file.path);
    if (!expected || seenFiles.has(file.path)) {
      throw new Error(`Aktivitätsmodell-Manifest: unerwartete Datei ${file.path}.`);
    }
    if (file.horizon_minutes !== expected.horizon || file.model_name !== expected.model) {
      throw new Error(`Aktivitätsmodell-Manifest: Metadaten für ${file.path} passen nicht zum Modell.`);
    }
    seenFiles.add(file.path);
  }

  const evaluation = parsed.evaluation;
  if (!evaluation || typeof evaluation !== "object" || !evaluation.models) {
    throw new Error("Aktivitätsmodell-Manifest: evaluation fehlt.");
  }
  for (const modelName of ACTIVITY_MODEL_NAMES) {
    for (const horizon of ACTIVITY_HORIZONS) {
      const entry = evaluation.models[modelName]?.[String(horizon)];
      if (!entry) {
        throw new Error(`Aktivitätsmodell-Manifest: Kennzahlen für ${modelName}/h${horizon} fehlen.`);
      }
      validateMetrics(entry.validation_2025, `${modelName}/h${horizon} Validierung 2025`);
      validateMetrics(entry.calibration_window, `${modelName}/h${horizon} Kalibrierfenster`);
    }
  }
  validateTailMap(parsed.tail_map, evaluation.calibration_window?.period_utc);
  validateLiveDomain(evaluation.live_domain);

  return parsed as ActivityModelManifest;
}

const LIVE_DOMAIN_MODEL_KEYS = [
  "h30_tweedie15",
  "h30_quantile75_full",
  "h60_tweedie15",
  "h60_tweedie15_tail_hinge_200",
  "h60_quantile75_full",
] as const;

function validateTailMap(value: unknown, calibrationPeriod: unknown): ActivityTailMap {
  if (!value || typeof value !== "object") {
    throw new Error("Aktivitätsmodell-Manifest: tail_map fehlt.");
  }
  const map = value as Record<string, unknown>;
  if (map.horizon_minutes !== 60 || map.model_name !== "tweedie15") {
    throw new Error("Aktivitätsmodell-Manifest: tail_map gilt nur für H=60/tweedie15.");
  }
  if (map.formula !== ACTIVITY_TAIL_MAP_FORMULA) {
    throw new Error("Aktivitätsmodell-Manifest: tail_map-Formel ist unerwartet.");
  }
  if (!isFiniteNumber(map.threshold_nt) || map.threshold_nt <= 0) {
    throw new Error("Aktivitätsmodell-Manifest: tail_map-Schwelle ungültig.");
  }
  if (!isFiniteNumber(map.beta) || map.beta <= 0 || map.beta >= 5) {
    throw new Error("Aktivitätsmodell-Manifest: tail_map-beta ungültig.");
  }
  if (map.monotone !== true) {
    throw new Error("Aktivitätsmodell-Manifest: tail_map muss monoton sein.");
  }
  if (map.zero_clipped_rows !== 0) {
    throw new Error("Aktivitätsmodell-Manifest: tail_map darf keine Zeilen auf 0 klemmen.");
  }
  if (
    !isFiniteNumber(map.target_top_decile_bias_fraction) ||
    map.target_top_decile_bias_fraction >= 0
  ) {
    throw new Error("Aktivitätsmodell-Manifest: tail_map-Zielbias ungültig.");
  }
  if (
    !Array.isArray(map.calibration_period_utc) ||
    map.calibration_period_utc.length !== 2 ||
    !Array.isArray(calibrationPeriod) ||
    calibrationPeriod.length !== 2 ||
    map.calibration_period_utc.some((item, i) => item !== calibrationPeriod[i])
  ) {
    throw new Error("Aktivitätsmodell-Manifest: tail_map-Fitzeitraum passt nicht zum Kalibrierfenster.");
  }
  return map as unknown as ActivityTailMap;
}

function validateLiveDomain(value: unknown): ActivityLiveDomain {
  if (!value || typeof value !== "object") {
    throw new Error("Aktivitätsmodell-Manifest: live_domain fehlt.");
  }
  const domain = value as Record<string, unknown>;
  if (domain.status !== "checked") {
    throw new Error("Aktivitätsmodell-Manifest: live_domain muss geprüft sein.");
  }
  if (domain.verdict !== "passed_with_limitations") {
    throw new Error("Aktivitätsmodell-Manifest: live_domain-Urteil unerwartet.");
  }
  if (typeof domain.source !== "string" || domain.source.trim() === "") {
    throw new Error("Aktivitätsmodell-Manifest: live_domain-Quelle fehlt.");
  }
  if (
    !Array.isArray(domain.period_utc) ||
    domain.period_utc.length !== 2 ||
    domain.period_utc.some((item) => typeof item !== "string") ||
    domain.period_utc[0] >= "2026-11-01T00:00:00Z" ||
    domain.period_utc[1] >= "2026-11-01T00:00:00Z"
  ) {
    throw new Error("Aktivitätsmodell-Manifest: live_domain-Zeitraum ungültig oder nicht gesperrt.");
  }
  if (!isFiniteNumber(domain.rows_evaluated) || domain.rows_evaluated <= 0) {
    throw new Error("Aktivitätsmodell-Manifest: live_domain-Zeilen ungültig.");
  }
  for (const key of [
    "coverage_gate_pass_fraction",
    "feature_corr_median",
    "raw_coverage_120_mean",
  ] as const) {
    if (!isFiniteNumber(domain[key])) {
      throw new Error(`Aktivitätsmodell-Manifest: live_domain-Kennzahl ${key} ungültig.`);
    }
  }
  if (
    (domain.coverage_gate_pass_fraction as number) < 0 ||
    (domain.coverage_gate_pass_fraction as number) > 1 ||
    (domain.raw_coverage_120_mean as number) < 0 ||
    (domain.raw_coverage_120_mean as number) > 1 ||
    Math.abs(domain.feature_corr_median as number) > 1
  ) {
    throw new Error("Aktivitätsmodell-Manifest: live_domain-Kennzahlen außerhalb des Wertebereichs.");
  }
  const liveModels = domain.models;
  if (!liveModels || typeof liveModels !== "object") {
    throw new Error("Aktivitätsmodell-Manifest: live_domain.models fehlt.");
  }
  const keys = Object.keys(liveModels).sort();
  if (
    keys.length !== LIVE_DOMAIN_MODEL_KEYS.length ||
    [...LIVE_DOMAIN_MODEL_KEYS].sort().some((key, i) => keys[i] !== key)
  ) {
    throw new Error("Aktivitätsmodell-Manifest: live_domain.models enthält unerwartete Einträge.");
  }
  for (const key of LIVE_DOMAIN_MODEL_KEYS) {
    const entry = (liveModels as Record<string, unknown>)[key] as
      | Record<string, unknown>
      | undefined;
    if (!entry || typeof entry !== "object") {
      throw new Error(`Aktivitätsmodell-Manifest: live_domain ${key} fehlt.`);
    }
    validateMetrics(entry.live, `live_domain ${key} live`);
    validateMetrics(entry.omni, `live_domain ${key} omni`);
  }
  return domain as unknown as ActivityLiveDomain;
}

function validateFeatureNames(actual: readonly string[], expected: readonly string[], context: string): void {
  if (actual.length !== expected.length || actual.some((name, i) => name !== expected[i])) {
    throw new Error(`${context}: Feature-Namen stimmen nicht mit dem Manifest überein.`);
  }
}

/** Parse the manifest and four LightGBM texts into a ready-to-run model set. */
export function parseActivityModelBundle(
  manifestText: string,
  modelTexts: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): ActivityModelSet {
  const manifest = parseActivityManifest(manifestText);
  const expected = manifest.feature_columns;
  const textFor = (fileName: string): string => {
    const value =
      modelTexts instanceof Map
        ? modelTexts.get(fileName)
        : (modelTexts as Record<string, string>)[fileName];
    if (typeof value !== "string") throw new Error(`Aktivitätsmodelltext fehlt: ${fileName}`);
    return value;
  };
  const boosters = {} as Record<ActivityHorizon, Record<ActivityModelName, LightGbmBooster>>;
  for (const horizon of ACTIVITY_HORIZONS) {
    boosters[horizon] = {} as Record<ActivityModelName, LightGbmBooster>;
    for (const modelName of ACTIVITY_MODEL_NAMES) {
      const entry = manifest.models[modelName].horizons[String(horizon)];
      const booster = parseLightGbmModel(textFor(entry.model_file));
      validateFeatureNames(booster.featureNames, expected, entry.model_file);
      boosters[horizon][modelName] = booster;
    }
  }
  return { manifest, featureColumns: expected, boosters };
}

function applyActivityLink(modelName: ActivityModelName, raw: number): number {
  if (!Number.isFinite(raw)) {
    throw new Error(`Aktivitätsmodell lieferte keinen endlichen Rohwert (${modelName}).`);
  }
  if (modelName === "tweedie15") {
    const value = Math.exp(raw);
    if (!Number.isFinite(value)) {
      throw new Error("Aktivitätsmodell tweedie15 lieferte keinen endlichen nT-Wert.");
    }
    return Math.max(0, value);
  }
  return Math.max(0, raw);
}

/**
 * Apply the shipped upper hinge tail map only to H=60 tweedie15; all other
 * model/horizon pairs keep their linked and clamped value.
 */
function applyActivityTailMap(
  manifest: ActivityModelManifest,
  horizon: ActivityHorizon,
  modelName: ActivityModelName,
  valueNt: number,
): number {
  const map = manifest.tail_map;
  if (horizon !== map.horizon_minutes || modelName !== map.model_name) return valueNt;
  const adjusted = valueNt + map.beta * Math.max(0, valueNt - map.threshold_nt);
  if (!Number.isFinite(adjusted)) {
    throw new Error("Aktivitätsmodell: Tail-Abbildung lieferte keinen endlichen nT-Wert.");
  }
  return Math.max(0, adjusted);
}

/**
 * Run all four boosters on one 99-feature vector (float32 like training). Returns raw
 * margins and nT values after the model-specific link, clamp and H=60 tail map.
 */
export function predictActivityModels(
  models: ActivityModelSet,
  features: readonly number[],
): ActivityModelPredictions {
  if (features.length !== models.featureColumns.length) {
    throw new Error(
      `Feature-Vektor hat ${features.length} Werte, erwartet ${models.featureColumns.length}.`,
    );
  }
  const x = features.map((value) => (Number.isFinite(value) ? Math.fround(value) : Number.NaN));
  const result = {} as ActivityModelPredictions;
  for (const horizon of ACTIVITY_HORIZONS) {
    const byModel = {} as Record<ActivityModelName, ActivityPrediction>;
    for (const modelName of ACTIVITY_MODEL_NAMES) {
      const raw = evaluateLightGbm(models.boosters[horizon][modelName], x);
      const linked = applyActivityLink(modelName, raw);
      byModel[assertModelName(modelName, "Modellliste")] = {
        raw,
        valueNt: applyActivityTailMap(models.manifest, horizon, modelName, linked),
      };
    }
    result[assertHorizon(horizon, "Horizontliste")] = byModel;
  }
  return result;
}

async function fetchText(url: string, fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} für ${url}`);
  return response.text();
}

/** Fetch the manifest and four boosters relative to `baseUrl`, then validate and parse. */
export async function loadActivityModels(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ActivityModelSet> {
  const directory = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const manifestUrl = new URL("live_models.json", directory).href;
  const manifestText = await fetchText(manifestUrl, fetchImpl);
  const preview = parseActivityManifest(manifestText);
  const fileNames = new Set<string>();
  for (const modelName of ACTIVITY_MODEL_NAMES) {
    for (const horizon of ACTIVITY_HORIZONS) {
      fileNames.add(preview.models[modelName].horizons[String(horizon)].model_file);
    }
  }
  const entries = await Promise.all(
    [...fileNames].map(async (fileName) => {
      const url = new URL(fileName, directory).href;
      return [fileName, await fetchText(url, fetchImpl)] as const;
    }),
  );
  return parseActivityModelBundle(manifestText, new Map(entries));
}
