/**
 * Writes or verifies core-manifest.json and release-manifest.json.
 *
 * Usage:
 *   node --experimental-strip-types scripts/release-manifest.mts --write --tag data-2026.12.28
 *   node --experimental-strip-types scripts/release-manifest.mts --write --tag data-2026.12.28 --commit <sha>
 *   node --experimental-strip-types scripts/release-manifest.mts --verify
 *
 * --write records the current HEAD commit in dataCommit. The release workflow
 * commits the manifests after this step and tags that release commit.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCoreManifest,
  buildReleaseManifest,
  CORE_MANIFEST_FILE,
  RELEASE_MANIFEST_FILE,
  verifyManifests,
} from "./lib/release-manifest.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

function valueOf(flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : undefined;
}

function usage(): never {
  console.error(
    "Aufruf: node --experimental-strip-types scripts/release-manifest.mts --write --tag data-JJJJ.MM.TT [--commit <sha>] | --verify",
  );
  process.exit(1);
}

function fail(issues: string[]): never {
  console.error("Manifestprüfung fehlgeschlagen:");
  for (const issue of issues) console.error(`- ${issue}`);
  process.exit(1);
}

if (args.includes("--verify")) {
  const issues = verifyManifests(ROOT);
  if (issues.length > 0) fail(issues);
  const core = buildCoreManifest(ROOT);
  console.log(`Manifeste gültig: ${core.files.length} Kern-Dateien, Release-Manifest und PWA-Daten stimmen.`);
  process.exit(0);
}

if (!args.includes("--write")) usage();
const tag = valueOf("--tag");
if (!tag) usage();
let commit = valueOf("--commit");
if (!commit) {
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    console.error("git rev-parse HEAD fehlgeschlagen; bitte --commit <sha> angeben.");
    process.exit(1);
  }
}
const createdAt = new Date().toISOString();

try {
  const coreManifest = buildCoreManifest(ROOT);
  const releaseManifest = buildReleaseManifest(ROOT, {
    release: tag,
    dataCommit: commit,
    createdAt,
  });
  writeFileSync(join(ROOT, CORE_MANIFEST_FILE), JSON.stringify(coreManifest, null, 2) + "\n");
  writeFileSync(join(ROOT, RELEASE_MANIFEST_FILE), JSON.stringify(releaseManifest, null, 2) + "\n");
  const issues = verifyManifests(ROOT);
  if (issues.length > 0) fail(issues);
  console.log(
    `Geschrieben: ${CORE_MANIFEST_FILE} (${coreManifest.files.length} Dateien), ${RELEASE_MANIFEST_FILE} (${releaseManifest.pwaData.length} PWA-Dateien, Release ${tag}, Daten-Commit ${commit.slice(0, 7)}).`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
