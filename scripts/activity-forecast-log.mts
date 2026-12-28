/**
 * Append one issued activity forecast to the compact archive file.
 *
 * Run by `.github/workflows/activity-check.yml` every ~15 minutes. The archive lives on
 * the orphan branch `activity-log` (file `activity_history.json`) so frequent commits do
 * not deploy Pages. Computation uses the same SWPC payload and frozen models as the tile.
 *
 * Run:
 *   node --experimental-strip-types scripts/activity-forecast-log.mts \
 *     [--file activity_history.json] [--merge remote_history.json] [--retain-days 32]
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getLiveForecast } from "../src/lib/live.ts";
import {
  parseActivityManifest,
  parseActivityModelBundle,
  type ActivityModelSet,
} from "../src/lib/substorm-activity-models.ts";
import {
  buildActivityForecastStatus,
  type ActivityForecastStatus,
} from "../src/lib/substorm-activity.ts";
import {
  appendActivityArchive,
  buildActivityArchiveRecord,
  emptyActivityArchive,
  mergeActivityArchives,
  parseActivityArchive,
  serializeActivityArchive,
  ACTIVITY_ARCHIVE_RETAIN_DAYS,
} from "../src/lib/substorm-activity-archive.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const FILE = arg("file", "activity_history.json");
const MERGE_FILE = arg("merge", "");
const RETAIN_DAYS = Number(arg("retain-days", String(ACTIVITY_ARCHIVE_RETAIN_DAYS)));
const RETRIES = 3;
const MODEL_DIR = new URL("../public/models/activity/", import.meta.url);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadModels(): ActivityModelSet {
  const manifestText = readFileSync(new URL("live_models.json", MODEL_DIR), "utf8");
  const manifest = parseActivityManifest(manifestText);
  const texts = new Map<string, string>();
  for (const modelName of ["tweedie15", "quantile75_full"] as const) {
    for (const horizon of [30, 60] as const) {
      const file = manifest.models[modelName].horizons[String(horizon)].model_file;
      texts.set(file, readFileSync(new URL(file, MODEL_DIR), "utf8"));
    }
  }
  return parseActivityModelBundle(manifestText, texts);
}

async function main(): Promise<void> {
  if (!Number.isFinite(RETAIN_DAYS) || RETAIN_DAYS <= 0) {
    throw new Error(`Ungültige Aufbewahrungsdauer: ${RETAIN_DAYS}`);
  }
  const existing = existsSync(FILE)
    ? parseActivityArchive(readFileSync(FILE, "utf8"))
    : emptyActivityArchive();
  if (MERGE_FILE) {
    if (!existsSync(FILE)) throw new Error(`Archivdatei fehlt: ${FILE}`);
    const local = existing;
    const remote = parseActivityArchive(readFileSync(MERGE_FILE, "utf8"));
    const merged = mergeActivityArchives(local, remote, { nowMs: Date.now(), retainDays: RETAIN_DAYS });
    if (!merged.changed) {
      console.log(`Archiv unverändert (${local.records.length} Einträge).`);
      return;
    }
    mkdirSync(dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp`;
    writeFileSync(tmp, serializeActivityArchive(merged.archive));
    renameSync(tmp, FILE);
    console.log(`Archiv zusammengeführt (${merged.archive.records.length} Einträge in ${FILE}).`);
    return;
  }
  const models = loadModels();
  let status: ActivityForecastStatus | null = null;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const forecast = await getLiveForecast(true);
      status = buildActivityForecastStatus({
        data: forecast.onset.data,
        dataError: forecast.onset.error,
        models,
        modelState: "ready",
        nowMs: Date.now(),
      });
      break;
    } catch (error) {
      lastError = error;
    }
    if (attempt < RETRIES) await sleep(15_000);
  }
  const nowMs = Date.now();
  if (!status) {
    status = buildActivityForecastStatus({
      data: null,
      dataError:
        lastError instanceof Error
          ? `SWPC-Abruf fehlgeschlagen: ${lastError.message}`
          : "SWPC-Abruf fehlgeschlagen.",
      models,
      modelState: "ready",
      nowMs,
    });
  }
  const record = buildActivityArchiveRecord(status, nowMs);
  const result = appendActivityArchive(existing, record, { nowMs, retainDays: RETAIN_DAYS });
  if (!result.changed) {
    console.log(`Keine neue Ausgabe (${record.t}, Status ${record.s}, ${existing.records.length} Einträge).`);
    return;
  }
  mkdirSync(dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, serializeActivityArchive(result.archive));
  renameSync(tmp, FILE);
  console.log(
    `Aufgezeichnet: ${record.t} Status ${record.s}${record.v ? ` Werte [${record.v.join(", ")}] nT` : ""} (${result.archive.records.length} Einträge in ${FILE}).`,
  );
}

main().catch((error) => {
  console.error("Aktivitätsarchiv-Skript fehlgeschlagen:", error);
  process.exit(1);
});
