import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

function runEvaluation(
  script: string,
  archiveArg: string,
  archive: unknown,
  extraArgs: string[] = [],
): { status: number; stdout: string; stderr: string; out: Record<string, unknown> | null; raw: string } {
  const dir = mkdtempSync(join(tmpdir(), "data-eval-test-"));
  try {
    const archivePath = join(dir, "archive.json");
    const outPath = join(dir, "verification.json");
    writeFileSync(archivePath, JSON.stringify(archive));
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        join(ROOT, "scripts", script),
        archiveArg,
        archivePath,
        "--cache",
        join(dir, "cache"),
        ...extraArgs,
        "--out",
        outPath,
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    const raw = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      out: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
      raw,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const lockedOnsetRecord = {
  t: "2026-12-25T15:30:00.000Z",
  s: "ok",
  src: "SOLAR1",
  age: 5,
  q: [0.9, 0.9, 0.9, 0],
  p: [0.1, 0.2, 0.3, 0.1, 0.2, 0.3],
  x: null,
};

const lockedActivityRecord = {
  t: "2026-12-25T15:30:00.000Z",
  s: "ok",
  src: "SOLAR1",
  age: 5,
  q: [0.9, 0.9, 0.9, 0],
  v: [1, 2, 3, 4],
};

test("onset evaluation writes test_locked for an archive with only locked records", () => {
  const run = runEvaluation("evaluate-onset-log.mts", "--archive", {
    schema: "onset-archive/1",
    updatedAt: "2026-12-25T15:30:00.000Z",
    retainedDays: 32,
    records: [lockedOnsetRecord],
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.out);
  assert.equal(run.out.status, "test_locked");
  assert.deepEqual(run.out.archive, {
    records: 0,
    okRecords: 0,
    firstIssue: null,
    lastIssue: null,
  });
  assert.deepEqual(run.out.omni, { years: [], firstAl: null, lastAl: null });
  assert.deepEqual(run.out.observedOnsets, []);
  assert.match(run.stdout, /gesperrten Testfenster/);
  assert.doesNotMatch(run.stdout, /Archiv leer/);
  assert.doesNotMatch(
    JSON.stringify({ archive: run.out.archive, omni: run.out.omni, observedOnsets: run.out.observedOnsets }),
    /2026-12-25|2026-11|2027-10/,
  );
});

test("onset evaluation still writes no_archive for a truly empty archive", () => {
  const run = runEvaluation("evaluate-onset-log.mts", "--archive", {
    schema: "onset-archive/1",
    updatedAt: null,
    retainedDays: 32,
    records: [],
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.out);
  assert.equal(run.out.status, "no_archive");
  assert.match(run.stdout, /Archiv leer \(0 gültige Ausgaben von 0 Einträgen\)/);
});

test("activity evaluation writes test_locked for an archive with only locked records", () => {
  const run = runEvaluation("evaluate-activity-log.mts", "--archive", {
    schema: "activity-archive/1",
    updatedAt: "2026-12-25T15:30:00.000Z",
    retainedDays: 32,
    records: [lockedActivityRecord],
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.out);
  assert.equal(run.out.status, "test_locked");
  assert.equal(run.out.schema, "activity-verification/1");
  assert.match(run.stdout, /gesperrte Testfenster|gesperrten Testfenster/);
  assert.doesNotMatch(JSON.stringify(run.out.archive ?? {}), /2026-12-25|2026-11|2027-10/);
});

test("public JSON files contain no local absolute paths", () => {
  const localPath = /(?:\/tmp\/|\/workspace\/|\/home\/|[A-Za-z]:\\)/;
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(ROOT, dir))) {
      const rel = join(dir, entry);
      if (statSync(join(ROOT, rel)).isDirectory()) walk(rel);
      else if (entry.endsWith(".json")) files.push(rel);
    }
  };
  walk("public");
  assert.ok(files.length > 200);
  for (const file of files) {
    assert.doesNotMatch(read(file), localPath, `${file} contains a local absolute path`);
  }
});

test("public data contains no raw OMNI files or raw OMNI labels", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(ROOT, dir))) {
      const rel = join(dir, entry);
      if (statSync(join(ROOT, rel)).isDirectory()) walk(rel);
      else files.push(rel);
    }
  };
  walk("public");
  for (const file of files) {
    const base = file.split("/").pop() ?? file;
    assert.doesNotMatch(base, /^omni_min\d+\.asc$/i, `raw OMNI file must not be public: ${file}`);
    assert.doesNotMatch(base, /^omni_.*\.asc$/i, `raw OMNI file must not be public: ${file}`);
  }
  for (const file of files.filter((f) => f.endsWith(".json"))) {
    assert.doesNotMatch(read(file), /omni_min\d+\.asc/i, `${file} references a raw OMNI file`);
  }
});

test("verification scripts do not publish local paths", () => {
  const live = read("scripts/evaluate-live-log.mts");
  assert.doesNotMatch(live, /file:\s*LOG_FILE/);
  const oval = read("scripts/check-oval-satellite-all.mts");
  assert.doesNotMatch(oval, /cache:\s*CACHE/);
});
