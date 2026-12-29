/**
 * Core and data release manifests for the split data repository.
 *
 * - core-manifest.json lists the shared core in src/lib (source of truth for the
 *   pinned copy in the PWA) with SHA-256 and byte size.
 * - release-manifest.json pins a tagged data release: core files, immutable PWA
 *   data files, contract schemas and the locked test window.
 *
 * Daily verification files (activity-verification.json, onset-verification.json,
 * validation-live-operational.json) are updated by scheduled workflows on main.
 * They are delivered to the PWA at runtime and are intentionally NOT part of the
 * immutable release manifest. Data-only reports are never part of it.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  HOLDOUT_END_EXCLUSIVE,
  HOLDOUT_START,
} from "../../src/lib/holdout-guard.ts";
import { ACTIVITY_ARCHIVE_SCHEMA } from "../../src/lib/substorm-activity-archive.ts";
import { ACTIVITY_VERIFICATION_SCHEMA } from "../../src/lib/substorm-activity-verification.ts";
import { ACTIVITY_MODEL_MANIFEST_SCHEMA } from "../../src/lib/substorm-activity-models.ts";
import { ONSET_ARCHIVE_SCHEMA } from "../../src/lib/substorm-onset-archive.ts";
import { ONSET_VERIFICATION_SCHEMA } from "../../src/lib/substorm-onset-verification.ts";

export const CORE_MANIFEST_SCHEMA = "aurora-core-manifest/1";
export const RELEASE_MANIFEST_SCHEMA = "aurora-data-release/1";
export const CORE_MANIFEST_FILE = "core-manifest.json";
export const RELEASE_MANIFEST_FILE = "release-manifest.json";
export const RELEASE_TAG_PATTERN = /^data-(\d{4})\.(\d{2})\.(\d{2})$/;
export const PWA_MIN_VERSION = "7.0.0";
export const LIVE_SOURCE_VALIDATION_SCHEMA = "live-source-validation/2";

export const CORE_FILES: readonly string[] = [
  "auroral-oval.ts",
  "ground-substorm.ts",
  "holdout-guard.ts",
  "live-source.ts",
  "live.ts",
  "positive-bay.ts",
  "probabilistic-model-sml.json",
  "probabilistic-model.json",
  "probabilistic.ts",
  "public-verification-error.ts",
  "substorm-activity-archive.ts",
  "substorm-activity-models.ts",
  "substorm-activity-verification.ts",
  "substorm-activity-watch.ts",
  "substorm-activity.ts",
  "substorm-onset-archive.ts",
  "substorm-onset-features.ts",
  "substorm-onset-models.ts",
  "substorm-onset-verification.ts",
  "substorm-onset.ts",
  "windmi.ts",
];

/** Immutable root data files copied into the PWA data snapshot. */
export const PWA_DATA_ROOT_FILES: readonly string[] = [
  "activity-check.json",
  "gem-2000-10.json",
  "ground-ring-stations.json",
  "onset-holdout.json",
  "places.json",
  "validation-ground-substorm.json",
  "validation-model.json",
  "validation-oval-satellite-all.json",
  "validation-positive-bay.json",
];

/** Directories copied completely into the PWA data snapshot. */
export const PWA_DATA_DIRS: readonly string[] = [
  "public/models",
  "public/data/storms",
];

/** Updated daily by workflows on main; runtime-fetched, never in a release manifest. */
export const PWA_MUTABLE_DAILY_FILES: readonly string[] = [
  "public/data/activity-verification.json",
  "public/data/onset-verification.json",
  "public/data/validation-live-operational.json",
];

/** Reports that stay in the data repository only. */
export const DATA_ONLY_REPORTS: readonly string[] = [
  "public/data/validation-live.json",
  "public/data/validation-live-source.json",
  "public/data/validation-magnetometer-index.json",
  "public/data/validation-oval-live.json",
  "public/data/validation-oval-satellite.json",
  "public/data/validation-oval-satellite-cgm.json",
  "public/data/validation-sml-model.json",
  "public/data/validation-supermag.json",
  "public/data/validation-supermag-phase2.json",
];

export interface FileManifestEntry {
  pwaPath: string;
  bytes: number;
  sha256: string;
}

export interface CoreFileManifestEntry extends FileManifestEntry {
  dataPath: string;
}

export interface CoreManifest {
  schema: string;
  files: CoreFileManifestEntry[];
}

export interface ReleaseManifest {
  schema: string;
  dataRelease: string;
  dataCommit: string;
  createdAt: string;
  core: CoreFileManifestEntry[];
  pwaData: FileManifestEntry[];
  compat: {
    pwaMinVersion: string;
    schemas: Record<string, string>;
  };
  testWindow: {
    start: string;
    endExclusive: string;
    locked: boolean;
  };
}

export function isValidReleaseTag(tag: string): boolean {
  const match = RELEASE_TAG_PATTERN.exec(tag);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function walkFiles(root: string, relDir: string): string[] {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) throw new Error(`Verzeichnis fehlt: ${relDir}`);
  const out: string[] = [];
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function collectPwaDataPaths(root: string): string[] {
  const paths: string[] = [];
  for (const dir of PWA_DATA_DIRS) paths.push(...walkFiles(root, dir));
  for (const file of PWA_DATA_ROOT_FILES) paths.push(`public/data/${file}`);
  return [...new Set(paths)].sort();
}

export function isAllowedPwaDataPath(relPath: string): boolean {
  if (PWA_DATA_DIRS.some((dir) => relPath.startsWith(`${dir}/`))) return true;
  return PWA_DATA_ROOT_FILES.some((file) => relPath === `public/data/${file}`);
}

export function fileManifestEntry(root: string, pwaPath: string): FileManifestEntry {
  const abs = join(root, pwaPath);
  if (!existsSync(abs)) throw new Error(`Datei fehlt: ${pwaPath}`);
  const contents = readFileSync(abs);
  return {
    pwaPath,
    bytes: contents.length,
    sha256: createHash("sha256").update(contents).digest("hex"),
  };
}

export function buildCoreManifest(root: string): CoreManifest {
  return {
    schema: CORE_MANIFEST_SCHEMA,
    files: CORE_FILES.map((name) => {
      const rel = `src/lib/${name}`;
      const entry = fileManifestEntry(root, rel);
      return { pwaPath: rel, dataPath: rel, bytes: entry.bytes, sha256: entry.sha256 };
    }),
  };
}

export function expectedCompat(): ReleaseManifest["compat"] {
  return {
    pwaMinVersion: PWA_MIN_VERSION,
    schemas: {
      liveSourceValidation: LIVE_SOURCE_VALIDATION_SCHEMA,
      onsetArchive: ONSET_ARCHIVE_SCHEMA,
      activityArchive: ACTIVITY_ARCHIVE_SCHEMA,
      onsetVerification: ONSET_VERIFICATION_SCHEMA,
      activityVerification: ACTIVITY_VERIFICATION_SCHEMA,
      activityModelManifest: ACTIVITY_MODEL_MANIFEST_SCHEMA,
    },
  };
}

export function expectedTestWindow(): ReleaseManifest["testWindow"] {
  return {
    start: HOLDOUT_START,
    endExclusive: HOLDOUT_END_EXCLUSIVE,
    locked: true,
  };
}

export function buildReleaseManifest(
  root: string,
  options: { release: string; dataCommit: string; createdAt: string },
): ReleaseManifest {
  if (!isValidReleaseTag(options.release)) {
    throw new Error(`Ungültiger Release-Tag: ${options.release} (erwartet data-JJJJ.MM.TT)`);
  }
  if (!/^[0-9a-f]{40}$/i.test(options.dataCommit)) {
    throw new Error(`Ungültiger Daten-Commit: ${options.dataCommit}`);
  }
  if (!Number.isFinite(Date.parse(options.createdAt))) {
    throw new Error(`Ungültiger createdAt-Zeitpunkt: ${options.createdAt}`);
  }
  const core = buildCoreManifest(root).files;
  const pwaData = collectPwaDataPaths(root).map((pwaPath) => fileManifestEntry(root, pwaPath));
  for (const entry of pwaData) {
    if (!isAllowedPwaDataPath(entry.pwaPath)) {
      throw new Error(`Nicht erlaubte PWA-Datei im Release-Manifest: ${entry.pwaPath}`);
    }
  }
  return {
    schema: RELEASE_MANIFEST_SCHEMA,
    dataRelease: options.release,
    dataCommit: options.dataCommit,
    createdAt: options.createdAt,
    core,
    pwaData,
    compat: expectedCompat(),
    testWindow: expectedTestWindow(),
  };
}

function readJsonFile(path: string, label: string, issues: string[]): unknown {
  if (!existsSync(path)) {
    issues.push(`${label} fehlt.`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    issues.push(`${label} ist kein gültiges JSON: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function checkFileEntries(
  root: string,
  entries: unknown,
  expectedPaths: readonly string[],
  label: string,
  issues: string[],
  options: { requireDataPath: boolean },
): void {
  if (!Array.isArray(entries)) {
    issues.push(`${label}: Liste fehlt oder ist kein Array.`);
    return;
  }
  const seen = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") {
      issues.push(`${label}: ungültiger Eintrag.`);
      continue;
    }
    const entry = raw as Record<string, unknown>;
    const pwaPath = entry.pwaPath;
    if (typeof pwaPath !== "string") {
      issues.push(`${label}: Eintrag ohne pwaPath.`);
      continue;
    }
    if (seen.has(pwaPath)) issues.push(`${label}: doppelter Eintrag ${pwaPath}.`);
    seen.add(pwaPath);
    if (options.requireDataPath) {
      if (entry.dataPath !== pwaPath) issues.push(`${label}: dataPath passt nicht zu ${pwaPath}.`);
    }
    if (!expectedPaths.includes(pwaPath)) {
      issues.push(`${label}: unerwartete Datei ${pwaPath}.`);
      continue;
    }
    try {
      const actual = fileManifestEntry(root, pwaPath);
      if (entry.bytes !== actual.bytes) {
        issues.push(`${label}: ${pwaPath} hat ${String(entry.bytes)} statt ${actual.bytes} Bytes.`);
      }
      if (entry.sha256 !== actual.sha256) {
        issues.push(`${label}: ${pwaPath} hat eine abweichende SHA-256-Prüfsumme.`);
      }
    } catch (error) {
      issues.push(`${label}: ${pwaPath} nicht prüfbar (${error instanceof Error ? error.message : String(error)}).`);
    }
  }
  for (const expectedPath of expectedPaths) {
    if (!seen.has(expectedPath)) issues.push(`${label}: Datei fehlt in der Liste: ${expectedPath}.`);
  }
}

export function verifyManifests(root: string): string[] {
  const issues: string[] = [];

  const coreManifestRaw = readJsonFile(join(root, CORE_MANIFEST_FILE), CORE_MANIFEST_FILE, issues);
  if (coreManifestRaw) {
    const coreManifest = coreManifestRaw as Partial<CoreManifest>;
    if (coreManifest.schema !== CORE_MANIFEST_SCHEMA) {
      issues.push(`${CORE_MANIFEST_FILE}: Schema ${String(coreManifest.schema)} statt ${CORE_MANIFEST_SCHEMA}.`);
    }
    const expectedCorePaths = CORE_FILES.map((name) => `src/lib/${name}`);
    checkFileEntries(root, coreManifest.files, expectedCorePaths, CORE_MANIFEST_FILE, issues, {
      requireDataPath: true,
    });
  }

  const releaseRaw = readJsonFile(join(root, RELEASE_MANIFEST_FILE), RELEASE_MANIFEST_FILE, issues);
  if (releaseRaw) {
    const release = releaseRaw as Partial<ReleaseManifest>;
    if (release.schema !== RELEASE_MANIFEST_SCHEMA) {
      issues.push(`${RELEASE_MANIFEST_FILE}: Schema ${String(release.schema)} statt ${RELEASE_MANIFEST_SCHEMA}.`);
    }
    if (typeof release.dataRelease !== "string" || !isValidReleaseTag(release.dataRelease)) {
      issues.push(`${RELEASE_MANIFEST_FILE}: dataRelease ${String(release.dataRelease)} ist ungültig.`);
    }
    if (typeof release.dataCommit !== "string" || !/^[0-9a-f]{40}$/i.test(release.dataCommit)) {
      issues.push(`${RELEASE_MANIFEST_FILE}: dataCommit ${String(release.dataCommit)} ist kein 40-stelliger SHA.`);
    }
    if (typeof release.createdAt !== "string" || !Number.isFinite(Date.parse(release.createdAt))) {
      issues.push(`${RELEASE_MANIFEST_FILE}: createdAt ${String(release.createdAt)} ist ungültig.`);
    }
    if (!isDeepStrictEqual(release.compat, expectedCompat())) {
      issues.push(`${RELEASE_MANIFEST_FILE}: compat passt nicht zu den erwarteten Schemas.`);
    }
    if (!isDeepStrictEqual(release.testWindow, expectedTestWindow())) {
      issues.push(`${RELEASE_MANIFEST_FILE}: testWindow passt nicht zur gesperrten Sperre.`);
    }

    const expectedCorePaths = CORE_FILES.map((name) => `src/lib/${name}`);
    checkFileEntries(root, release.core, expectedCorePaths, `${RELEASE_MANIFEST_FILE} core`, issues, {
      requireDataPath: true,
    });

    const expectedDataPaths = collectPwaDataPaths(root);
    checkFileEntries(root, release.pwaData, expectedDataPaths, `${RELEASE_MANIFEST_FILE} pwaData`, issues, {
      requireDataPath: false,
    });

    if (Array.isArray(release.pwaData)) {
      for (const entry of release.pwaData as FileManifestEntry[]) {
        if (typeof entry?.pwaPath !== "string") continue;
        if (!isAllowedPwaDataPath(entry.pwaPath)) {
          issues.push(`${RELEASE_MANIFEST_FILE}: ${entry.pwaPath} ist keine erlaubte PWA-Datei.`);
        }
        if (PWA_MUTABLE_DAILY_FILES.includes(entry.pwaPath)) {
          issues.push(`${RELEASE_MANIFEST_FILE}: ${entry.pwaPath} ist täglich veränderlich und darf nicht im Release-Manifest stehen.`);
        }
        if (DATA_ONLY_REPORTS.includes(entry.pwaPath)) {
          issues.push(`${RELEASE_MANIFEST_FILE}: ${entry.pwaPath} ist ein reiner Bericht und gehört nicht in die PWA.`);
        }
      }
    }
  }

  return issues;
}
