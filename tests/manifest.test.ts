import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CORE_FILES,
  CORE_MANIFEST_SCHEMA,
  DATA_ONLY_REPORTS,
  PWA_DATA_ROOT_FILES,
  PWA_MUTABLE_DAILY_FILES,
  RELEASE_MANIFEST_SCHEMA,
  collectPwaDataPaths,
  isAllowedPwaDataPath,
  isValidReleaseTag,
  verifyManifests,
  type CoreManifest,
  type ReleaseManifest,
} from "../scripts/lib/release-manifest.ts";
import { HOLDOUT_END_EXCLUSIVE, HOLDOUT_START } from "../src/lib/holdout-guard.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const readJson = <T>(path: string) => JSON.parse(read(path)) as T;

test("core-manifest.json and release-manifest.json pass verification", () => {
  assert.deepEqual(verifyManifests(ROOT), []);
});

test("core manifest lists the full shared core with hashes and sizes", () => {
  const core = readJson<CoreManifest>("core-manifest.json");
  assert.equal(core.schema, CORE_MANIFEST_SCHEMA);
  assert.equal(core.files.length, CORE_FILES.length);
  assert.deepEqual(
    core.files.map((file) => file.pwaPath),
    CORE_FILES.map((name) => `src/lib/${name}`),
  );
  for (const file of core.files) {
    assert.equal(file.dataPath, file.pwaPath);
    assert.match(file.sha256, /^[0-9a-f]{64}$/);
    assert.ok(file.bytes > 0);
  }
  const names = core.files.map((file) => file.pwaPath);
  assert.ok(names.includes("src/lib/substorm-activity-watch.ts"), "dependency of substorm-activity.ts");
  assert.ok(names.includes("src/lib/probabilistic-model.json"));
  assert.ok(names.includes("src/lib/probabilistic-model-sml.json"));
  assert.ok(names.every((name) => name.startsWith("src/lib/")));
});

test("release manifest pins the allowed PWA snapshot and the locked test window", () => {
  const release = readJson<ReleaseManifest>("release-manifest.json");
  assert.equal(release.schema, RELEASE_MANIFEST_SCHEMA);
  assert.match(release.dataRelease, /^data-\d{4}\.\d{2}\.\d{2}$/);
  assert.ok(isValidReleaseTag(release.dataRelease), `invalid release tag ${release.dataRelease}`);
  assert.match(release.dataCommit, /^[0-9a-f]{40}$/);
  assert.ok(Number.isFinite(Date.parse(release.createdAt)));
  assert.deepEqual(release.testWindow, {
    start: HOLDOUT_START,
    endExclusive: HOLDOUT_END_EXCLUSIVE,
    locked: true,
  });
  assert.equal(release.compat.pwaMinVersion, "7.0.0");
  assert.equal(release.compat.schemas.liveSourceValidation, "live-source-validation/2");

  const core = readJson<CoreManifest>("core-manifest.json");
  assert.deepEqual(release.core, core.files);

  const pwaPaths = release.pwaData.map((file) => file.pwaPath);
  assert.deepEqual(pwaPaths, collectPwaDataPaths(ROOT));
  for (const required of [
    "public/models/substorm-onset/live_models.json",
    "public/models/substorm-onset/xgboost_h60.json",
    "public/models/activity/live_models.json",
    "public/models/activity/lightgbm_h60_tweedie15.txt",
    "public/data/storms/index.json",
    "public/data/places.json",
    "public/data/gem-2000-10.json",
    "public/data/onset-holdout.json",
    "public/data/activity-check.json",
    "public/data/validation-model.json",
    "public/data/validation-oval-satellite-all.json",
    "public/data/ground-ring-stations.json",
    "public/data/validation-ground-substorm.json",
    "public/data/validation-positive-bay.json",
  ]) {
    assert.ok(pwaPaths.includes(required), `missing PWA file ${required}`);
  }
  assert.ok(pwaPaths.length > 190, `expected a full snapshot, got ${pwaPaths.length}`);
  for (const path of pwaPaths) {
    assert.ok(isAllowedPwaDataPath(path), `unexpected PWA path ${path}`);
  }
  for (const path of PWA_MUTABLE_DAILY_FILES) {
    assert.ok(!pwaPaths.includes(path), `daily verification file must stay out of release manifest: ${path}`);
  }
  for (const path of DATA_ONLY_REPORTS) {
    assert.ok(!pwaPaths.includes(path), `data-only report must stay out of PWA snapshot: ${path}`);
  }
  for (const file of release.pwaData) {
    assert.match(file.sha256, /^[0-9a-f]{64}$/);
    assert.ok(file.bytes > 0);
  }
  assert.equal(PWA_DATA_ROOT_FILES.length, 9);
});

test("release tag and allowed PWA path validation reject bad input", () => {
  assert.equal(isValidReleaseTag("data-2026.12.28"), true);
  assert.equal(isValidReleaseTag("data-2024.02.29"), true);
  assert.equal(isValidReleaseTag("data-2026-12-28"), false);
  assert.equal(isValidReleaseTag("v2026.12.28"), false);
  assert.equal(isValidReleaseTag("data-2026.13.01"), false);
  assert.equal(isValidReleaseTag("data-2026.02.30"), false);
  assert.equal(isAllowedPwaDataPath("public/data/places.json"), true);
  assert.equal(isAllowedPwaDataPath("public/models/activity/live_models.json"), true);
  assert.equal(isAllowedPwaDataPath("public/data/storms/index.json"), true);
  assert.equal(isAllowedPwaDataPath("public/data/validation-supermag.json"), false);
  assert.equal(isAllowedPwaDataPath("public/data/validation-live-source.json"), false);
  assert.equal(isAllowedPwaDataPath("public/data/onset-verification.json"), false);
  assert.equal(isAllowedPwaDataPath("scripts/train-probabilistic-long.mjs"), false);
});

test("manifest verification detects a changed core file", () => {
  const temp = mkdtempSync(join(tmpdir(), "data-manifest-tamper-"));
  try {
    cpSync(ROOT, temp, {
      recursive: true,
      filter: (source) => !/(?:^|\/)(?:\.git|node_modules)(?:\/|$)/.test(source),
    });
    const file = join(temp, "src/lib/windmi.ts");
    writeFileSync(file, readFileSync(file, "utf8") + "\n// tampered\n");
    const issues = verifyManifests(temp);
    assert.ok(issues.some((issue) => issue.includes("src/lib/windmi.ts")), issues.join("\n"));
    assert.ok(
      issues.some((issue) => /SHA-256|Prüfsumme/.test(issue)),
      `expected a checksum issue, got: ${issues.join("\n")}`,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
