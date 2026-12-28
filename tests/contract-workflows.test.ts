import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTIVITY_ARCHIVE_DEFAULT_URL,
  ACTIVITY_ARCHIVE_RETAIN_DAYS,
  ACTIVITY_ARCHIVE_SCHEMA,
  ACTIVITY_ARCHIVE_STEP_MINUTES,
} from "../src/lib/substorm-activity-archive.ts";
import { ACTIVITY_VERIFICATION_SCHEMA } from "../src/lib/substorm-activity-verification.ts";
import { ACTIVITY_MODEL_MANIFEST_SCHEMA } from "../src/lib/substorm-activity-models.ts";
import { ONSET_ARCHIVE_DEFAULT_URL, ONSET_ARCHIVE_RETAIN_DAYS, ONSET_ARCHIVE_SCHEMA, ONSET_ARCHIVE_STEP_MINUTES } from "../src/lib/substorm-onset-archive.ts";
import { ONSET_VERIFICATION_SCHEMA } from "../src/lib/substorm-onset-verification.ts";
import { HOLDOUT_END_EXCLUSIVE, HOLDOUT_START } from "../src/lib/holdout-guard.ts";
import { expectedCompat } from "../scripts/lib/release-manifest.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const readJson = (path: string) => JSON.parse(read(path)) as Record<string, unknown>;

function jsonFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, entry);
    if (statSync(join(ROOT, rel)).isDirectory()) out.push(...jsonFiles(rel));
    else if (entry.endsWith(".json")) out.push(rel);
  }
  return out;
}

function runScript(args: string[], env: Record<string, string> = {}): { status: number; output: string } {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 20_000,
  });
  return { status: run.status ?? 1, output: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
}

test("test window and contract schemas stay pinned", () => {
  assert.equal(HOLDOUT_START, "2026-11-01T00:00:00Z");
  assert.equal(HOLDOUT_END_EXCLUSIVE, "2027-11-01T00:00:00Z");
  assert.equal(ONSET_ARCHIVE_SCHEMA, "onset-archive/1");
  assert.equal(ACTIVITY_ARCHIVE_SCHEMA, "activity-archive/1");
  assert.equal(ONSET_VERIFICATION_SCHEMA, "onset-live-verification/1");
  assert.equal(ACTIVITY_VERIFICATION_SCHEMA, "activity-verification/1");
  assert.equal(ACTIVITY_MODEL_MANIFEST_SCHEMA, "activity_horizon_live_models_v2");
  assert.deepEqual(expectedCompat().schemas, {
    liveSourceValidation: "live-source-validation/2",
    onsetArchive: "onset-archive/1",
    activityArchive: "activity-archive/1",
    onsetVerification: "onset-live-verification/1",
    activityVerification: "activity-verification/1",
    activityModelManifest: "activity_horizon_live_models_v2",
  });
  assert.match(read("scripts/validate-live-source.mts"), /schema:\s*"live-source-validation\/2"/);
  assert.equal(readJson("public/data/validation-live-source.json").schema, "live-source-validation/2");
  assert.equal(readJson("public/data/onset-verification.json").schema, ONSET_VERIFICATION_SCHEMA);
  assert.equal(readJson("public/data/activity-verification.json").schema, ACTIVITY_VERIFICATION_SCHEMA);
  assert.equal(readJson("public/models/activity/live_models.json").schema, ACTIVITY_MODEL_MANIFEST_SCHEMA);
  for (const status of ["test_locked", "no_archive", "ok", "omni_unavailable", "insufficient_log"]) {
    assert.ok(status.length > 0);
  }
  const liveStatus = readJson("public/data/validation-live-operational.json").status;
  assert.ok(["test_locked", "no_archive", "ok", "omni_unavailable", "insufficient_log"].includes(String(liveStatus)));
});

test("archive defaults and retention target the data repository", () => {
  assert.equal(
    ONSET_ARCHIVE_DEFAULT_URL,
    "https://raw.githubusercontent.com/kai1973i/substorm-aurora-data/onset-log/onset_history.json",
  );
  assert.equal(
    ACTIVITY_ARCHIVE_DEFAULT_URL,
    "https://raw.githubusercontent.com/kai1973i/substorm-aurora-data/activity-log/activity_history.json",
  );
  assert.equal(ONSET_ARCHIVE_RETAIN_DAYS, 32);
  assert.equal(ACTIVITY_ARCHIVE_RETAIN_DAYS, 32);
  assert.equal(ONSET_ARCHIVE_STEP_MINUTES, 15);
  assert.equal(ACTIVITY_ARCHIVE_STEP_MINUTES, 15);
});

test("runtime code, scripts and workflows contain no old repository reference", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(ROOT, dir))) {
      if (entry === "node_modules" || entry === ".git") continue;
      const rel = join(dir, entry);
      if (statSync(join(ROOT, rel)).isDirectory()) walk(rel);
      else if (/\.(ts|mts|mjs|c|yml|yaml)$/.test(entry)) files.push(rel);
    }
  };
  for (const dir of ["src/lib", "scripts", ".github/workflows"]) walk(dir);
  assert.ok(files.length > 30);
  for (const file of files) {
    assert.doesNotMatch(read(file), /kai1973i\/substorm-aurora-forecast/, `${file} references the old repository`);
  }
});

test("dynamic fetch scripts carry a test-window guard", () => {
  const expectedGuards: Record<string, RegExp> = {
    "evaluate-live-log.mts": /segmentsOutsideHoldout|intervalOverlapsHoldout/,
    "evaluate-onset-log.mts": /segmentsOutsideHoldout/,
    "evaluate-activity-log.mts": /segmentsOutsideHoldout/,
    "validate-live-source.mts": /assertBeforeTestWindow/,
    "build-storm-replay.mts": /intervalOverlapsHoldout/,
    "check-oval-ovation.mjs": /intervalOverlapsHoldout/,
    "validate-ground-substorm.mts": /yearlyFileOverlapsHoldout/,
    "fetch-omni-ace.mts": /yearlyFileOverlapsHoldout/,
    "fetch-supermag.mjs": /yearlyFileOverlapsHoldout/,
  };
  for (const [name, pattern] of Object.entries(expectedGuards)) {
    const source = read(`scripts/${name}`);
    assert.match(source, pattern, `${name} must call a holdout guard`);
    if (name !== "validate-live-source.mts") {
      assert.match(source, /holdout-guard\.ts/, `${name} must import holdout-guard.ts`);
    }
    assert.match(source, /Testfenster/, `${name} must explain the locked test window`);
  }
});

test("locked years are rejected before any fetch", () => {
  const temp = mkdtempSync(join(tmpdir(), "data-year-guard-"));
  try {
    const ace = runScript([join(ROOT, "scripts/fetch-omni-ace.mts"), join(temp, "ace"), "2026"]);
    assert.notEqual(ace.status, 0, "fetch-omni-ace must reject 2026");
    assert.match(ace.output, /Testfenster/);
    assert.equal(existsSync(join(temp, "ace")), false, "no cache directory before the guard");

    const supermag = runScript([join(ROOT, "scripts/fetch-supermag.mjs"), join(temp, "supermag"), "2026"]);
    assert.notEqual(supermag.status, 0, "fetch-supermag must reject 2026");
    assert.match(supermag.output, /Testfenster/);
    assert.equal(existsSync(join(temp, "supermag")), false, "no cache directory before the guard");

    const out = join(temp, "ground.json");
    const ground = runScript([
      join(ROOT, "scripts/validate-ground-substorm.mts"),
      "--year",
      "2026",
      "--ring-dir",
      join(temp, "ring"),
      "--omni-dir",
      join(temp, "omni"),
      "--out",
      out,
    ]);
    assert.notEqual(ground.status, 0, "validate-ground-substorm must reject 2026");
    assert.match(ground.output, /Testfenster/);
    assert.equal(existsSync(out), false, "no output before the guard");

    const supermag2027 = runScript([join(ROOT, "scripts/fetch-supermag.mjs"), join(temp, "supermag-2027"), "2027"]);
    assert.notEqual(supermag2027.status, 0, "fetch-supermag must reject 2027");
    assert.match(supermag2027.output, /Testfenster/);
    assert.equal(existsSync(join(temp, "supermag-2027")), false, "no cache directory before the guard");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("workflows stay in the data repository and do not trigger a Pages deploy", () => {
  const names = ["live-check.yml", "onset-check.yml", "activity-check.yml", "validate.yml", "release.yml"];
  for (const name of names) {
    const source = read(`.github/workflows/${name}`);
    assert.doesNotMatch(source, /deploy\.yml/, `${name} must not trigger a Pages deploy`);
    assert.doesNotMatch(source, /actions:\s*write/, `${name} must not request actions: write`);
    assert.doesNotMatch(source, /kai1973i\/substorm-aurora-forecast/, `${name} must not reference the old repository`);
  }

  const live = read(".github/workflows/live-check.yml");
  assert.match(live, /cron:\s*"\*\/15 \* \* \* \*"/);
  assert.match(live, /live_predictions\.jsonl/);
  assert.match(live, /refs\/heads\/live-log/);
  assert.match(live, /--out public\/data\/validation-live-operational\.json/);
  assert.match(live, /permissions:\n\s+contents: write/);

  const onset = read(".github/workflows/onset-check.yml");
  assert.match(onset, /cron:\s*"\*\/15 \* \* \* \*"/);
  assert.match(onset, /onset_history\.json/);
  assert.match(onset, /refs\/heads\/onset-log/);
  assert.match(onset, /--out public\/data\/onset-verification\.json/);
  assert.match(onset, /public\/models\/substorm-onset\/live_models\.json/);

  const activity = read(".github/workflows/activity-check.yml");
  assert.match(activity, /cron:\s*"\*\/15 \* \* \* \*"/);
  assert.match(activity, /activity_history\.json/);
  assert.match(activity, /refs\/heads\/activity-log/);
  assert.match(activity, /--out public\/data\/activity-verification\.json/);

  const validate = read(".github/workflows/validate.yml");
  assert.match(validate, /npm test/);
  assert.match(validate, /npx tsc --noEmit/);
  assert.match(validate, /npm run release:verify/);

  const release = read(".github/workflows/release.yml");
  assert.match(release, /npm run release:prepare -- --tag "\$TAG"/);
  assert.match(release, /git tag -a "\$TAG"/);
  assert.match(release, /refs\/tags\/\$TAG/);
  assert.match(release, /gh release create "\$TAG"/);
  assert.match(release, /permissions:\n\s+contents: write/);
});

test("JSON files in public are readable and verification files carry valid statuses", () => {
  const files = jsonFiles("public");
  assert.ok(files.length > 200);
  for (const file of files) {
    assert.doesNotThrow(() => JSON.parse(read(file)), `${file} must be valid JSON`);
  }
  const statusAllowed = new Set(["test_locked", "no_archive", "ok", "omni_unavailable", "insufficient_log", "data_error"]);
  assert.ok(statusAllowed.has(String(readJson("public/data/onset-verification.json").status)));
  assert.ok(statusAllowed.has(String(readJson("public/data/activity-verification.json").status)));
  assert.ok(statusAllowed.has(String(readJson("public/data/validation-live-operational.json").status)));
});
