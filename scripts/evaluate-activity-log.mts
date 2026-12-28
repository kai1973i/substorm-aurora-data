/**
 * Evaluate archived activity forecasts against delayed OMNI 1-minute AL/AE.
 *
 * The locked test window 2026-11-01..2027-10-31 is excluded before any request. If the
 * archive contains only records inside that window, the script writes status `test_locked`
 * and makes no OMNI request. OMNI uses NASA CDAWeb HAPI OMNI_HRO_1MIN (AL_INDEX, AE_INDEX).
 *
 * Run:
 *   node --experimental-strip-types scripts/evaluate-activity-log.mts \
 *     [--archive activity_history.json] [--cache /tmp/omni-activity-log] \
 *     [--out public/data/activity-verification.json]
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  emptyActivityArchive,
  parseActivityArchive,
  type ActivityArchiveRecord,
} from "../src/lib/substorm-activity-archive.ts";
import {
  ACTIVITY_TEST_END_MS,
  ACTIVITY_TEST_START_MS,
  ACTIVITY_VERIFICATION_SCHEMA,
  emptyActivityVerification,
  evaluateActivityArchive,
  evaluableActivityRecords,
  parseActivityVerification,
} from "../src/lib/substorm-activity-verification.ts";
import { publicVerificationError } from "../src/lib/public-verification-error.ts";
import { segmentsOutsideHoldout } from "../src/lib/holdout-guard.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const ARCHIVE_FILE = arg("archive", "activity_history.json");
const OUT = arg("out", "public/data/activity-verification.json");
const CACHE_DIR = arg("cache", "/tmp/omni-activity-log");

function writeOut(value: unknown): void {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(value, null, 2)}\n`);
}

function readExistingVerification(): ReturnType<typeof parseActivityVerification> | null {
  try {
    if (!existsSync(OUT) || statSync(OUT).size === 0) return null;
    return parseActivityVerification(readFileSync(OUT, "utf8"));
  } catch {
    return null;
  }
}

function parseCsv(text: string): { al: Map<number, number>; ae: Map<number, number> } {
  const al = new Map<number, number>();
  const ae = new Map<number, number>();
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split(",");
    const t = Date.parse(parts[0] ?? "");
    if (!Number.isFinite(t)) continue;
    const alValue = parts[1] === undefined || parts[1] === "" ? NaN : Number(parts[1]);
    const aeValue = parts[2] === undefined || parts[2] === "" ? NaN : Number(parts[2]);
    if (Number.isFinite(alValue) && Math.abs(alValue) < 9999) al.set(t, alValue);
    if (Number.isFinite(aeValue) && Math.abs(aeValue) < 9999) ae.set(t, aeValue);
  }
  return { al, ae };
}

function allowedSegments(records: ActivityArchiveRecord[]): Array<[number, number]> {
  if (records.length === 0) return [];
  const lo = Math.min(...records.map((r) => Date.parse(r.t) - 60_000));
  const hi = Math.max(...records.map((r) => Date.parse(r.t) + (60 + 5) * 60_000));
  return segmentsOutsideHoldout(lo, hi);
}

async function fetchSegment(startMs: number, endMs: number): Promise<string> {
  const key = `${new Date(startMs).toISOString()}_${new Date(endMs).toISOString()}`.replace(/[:.]/g, "-");
  const path = join(CACHE_DIR, `${key}.csv`);
  if (existsSync(path) && statSync(path).size > 100) return readFileSync(path, "utf8");
  const url =
    "https://cdaweb.gsfc.nasa.gov/hapi/data?id=OMNI_HRO_1MIN" +
    `&time.min=${new Date(startMs).toISOString()}&time.max=${new Date(endMs).toISOString()}` +
    "&parameters=AL_INDEX,AE_INDEX";
  console.log(`Lade OMNI AL/AE ${new Date(startMs).toISOString()}..${new Date(endMs).toISOString()} ...`);
  const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} beim Laden der OMNI-1-min-Daten (AL/AE).`);
  }
  const text = await res.text();
  if (!text.includes(",")) throw new Error("Unerwartete OMNI-Antwort.");
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(path, text);
  return text;
}

async function main(): Promise<void> {
  const generatedAt = new Date().toISOString();
  let archive = emptyActivityArchive();
  if (existsSync(ARCHIVE_FILE) && statSync(ARCHIVE_FILE).size > 0) {
    archive = parseActivityArchive(readFileSync(ARCHIVE_FILE, "utf8"));
  }
  const ok = archive.records.filter((r) => r.s === "ok" && r.v !== null);
  if (ok.length === 0) {
    const out = emptyActivityVerification({
      generatedAt,
      status: "no_archive",
      description:
        "Verzögerte Prüfung der archivierten Aktivitätsprognosen gegen OMNI-AL/AE. Das Archiv enthält noch keine gültige Ausgabe; der Workflow muss zuerst laufen.",
      error: null,
    });
    writeOut(out);
    console.log(`Archiv leer; geschrieben: ${OUT}`);
    return;
  }
  const evaluable = [
    ...evaluableActivityRecords(ok, 30),
    ...evaluableActivityRecords(ok, 60),
  ];
  if (evaluable.length === 0) {
    const out = evaluateActivityArchive({
      records: ok,
      alByMinute: new Map(),
      generatedAt,
    });
    writeOut(out);
    console.log(`Nur gesperrte Testfenster-Zeiten (${ok.length} gültige Ausgaben); keine OMNI-Anfrage.`);
    return;
  }
  try {
    const alByMinute = new Map<number, number>();
    const aeByMinute = new Map<number, number>();
    for (const [start, end] of allowedSegments(evaluable)) {
      // Additional guard: requested segment must not overlap the locked test window.
      if (end > ACTIVITY_TEST_START_MS && start < ACTIVITY_TEST_END_MS) {
        throw new Error("OMNI-Anfrage würde das gesperrte Testfenster berühren.");
      }
      const parsed = parseCsv(await fetchSegment(start, end));
      for (const [t, v] of parsed.al) alByMinute.set(t, v);
      for (const [t, v] of parsed.ae) aeByMinute.set(t, v);
    }
    const out = evaluateActivityArchive({ records: ok, alByMinute, aeByMinute, generatedAt });
    parseActivityVerification(JSON.stringify(out));
    writeOut(out);
    console.log(
      `geschrieben: ${OUT} (status=${out.status}, auswertbar=${out.archive?.evaluableRecords ?? 0})`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const previous = readExistingVerification();
    if (previous) {
      console.warn(
        `OMNI nicht verfügbar: ${message}; vorherige Prüfdatei bleibt unverändert (${OUT}, Status ${previous.status}).`,
      );
      return;
    }
    const out = emptyActivityVerification({
      generatedAt,
      status: "omni_unavailable",
      description:
        "Die verzögerte AL/AE-Prüfung konnte in diesem Lauf nicht geladen werden; es liegt keine gültige vorherige Prüfdatei vor.",
      error: publicVerificationError(message),
    });
    out.schema = ACTIVITY_VERIFICATION_SCHEMA;
    writeOut(out);
    console.warn(`OMNI nicht verfügbar: ${message}`);
  }
}

main().catch((error) => {
  console.error("Aktivitätsprüfung fehlgeschlagen:", error);
  process.exit(1);
});
