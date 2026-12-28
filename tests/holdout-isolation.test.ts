import test from "node:test";
import assert from "node:assert/strict";
import {
  intervalOverlapsHoldout,
  yearlyFileOverlapsHoldout,
} from "../src/lib/holdout-guard.ts";
import {
  evaluateActivityArchive,
} from "../src/lib/substorm-activity-verification.ts";
import type { ActivityArchiveRecord } from "../src/lib/substorm-activity-archive.ts";
import {
  evaluateOnsetArchive,
  onsetArchiveMetadata,
} from "../src/lib/substorm-onset-verification.ts";
import type { OnsetArchiveRecord } from "../src/lib/substorm-onset-archive.ts";

function activityRecord(t: string): ActivityArchiveRecord {
  return { t, s: "ok", src: "SYNTHETIC", age: 0, q: [1, 1, 1, 0], v: [1, 2, 3, 4] };
}

function onsetRecord(t: string): OnsetArchiveRecord {
  return {
    t,
    s: "ok",
    src: "SYNTHETIC",
    age: 0,
    q: [1, 1, 1, 0],
    p: [0.1, 0.2, 0.3, 0.1, 0.2, 0.3],
  };
}

test("annual local OMNI files fail closed for every year intersecting the holdout", () => {
  assert.equal(yearlyFileOverlapsHoldout(2025), false);
  assert.equal(yearlyFileOverlapsHoldout(2026), true);
  assert.equal(yearlyFileOverlapsHoldout(2027), true);
  assert.equal(yearlyFileOverlapsHoldout(2028), false);
  assert.equal(yearlyFileOverlapsHoldout(Number.NaN), true);
  assert.equal(yearlyFileOverlapsHoldout(2026.5), true);
});

test("activity archive metadata excludes locked issue times and counts", () => {
  const safe = activityRecord("2026-10-31T20:00:00.000Z");
  const nearBoundary = activityRecord("2026-10-31T23:00:00.000Z");
  const locked = activityRecord("2026-11-01T00:00:00.000Z");
  assert.equal(
    intervalOverlapsHoldout(
      Date.parse(nearBoundary.t) + 60 * 60_000,
      Date.parse(nearBoundary.t) + 65 * 60_000,
    ),
    true,
  );

  const verification = evaluateActivityArchive({
    records: [safe, nearBoundary, locked],
    alByMinute: new Map(),
    generatedAt: "2026-12-28T00:00:00Z",
  });
  assert.deepEqual(verification.archive, {
    records: 1,
    okRecords: 1,
    evaluableRecords: 3,
    firstIssue: safe.t,
    lastIssue: safe.t,
  });
  assert.doesNotMatch(JSON.stringify(verification.archive), /2026-11|2027-11/);

  const onlyLocked = evaluateActivityArchive({
    records: [locked],
    alByMinute: new Map(),
    generatedAt: "2026-12-28T00:00:00Z",
  });
  assert.equal(onlyLocked.status, "test_locked");
  assert.deepEqual(onlyLocked.archive, {
    records: 0,
    okRecords: 0,
    evaluableRecords: 0,
    firstIssue: null,
    lastIssue: null,
  });
});

test("onset archive metadata and evaluation exclude locked issue times and counts", () => {
  const safe = onsetRecord("2026-10-31T20:00:00.000Z");
  const overlapsBoundary = onsetRecord("2026-10-31T22:31:00.000Z");
  const locked = onsetRecord("2026-11-01T00:00:00.000Z");
  const records = [safe, overlapsBoundary, locked];
  const metadata = onsetArchiveMetadata(records);
  assert.deepEqual(metadata, {
    records: 1,
    okRecords: 1,
    firstIssue: safe.t,
    lastIssue: safe.t,
  });
  assert.doesNotMatch(JSON.stringify(metadata), /2026-11|2027-11/);

  const verification = evaluateOnsetArchive({
    records,
    alTimesMs: [],
    onsetsMs: [],
    thresholds: {
      lightgbm: { 15: 0.1, 30: 0.1, 60: 0.1 },
      xgboost: { 15: 0.1, 30: 0.1, 60: 0.1 },
    },
    generatedAt: "2026-12-28T00:00:00Z",
  });
  assert.equal(verification.archive.records, 1);
  assert.equal(verification.archive.okRecords, 1);
  assert.equal(verification.archive.firstIssue, safe.t);
  assert.equal(verification.archive.lastIssue, safe.t);
  assert.equal(verification.status, "no_omni_coverage");

  const onlyLocked = evaluateOnsetArchive({
    records: [locked],
    alTimesMs: [Date.parse("2026-11-01T00:00:00Z")],
    onsetsMs: [Date.parse("2026-11-01T00:01:00Z")],
    thresholds: {
      lightgbm: { 15: 0.1, 30: 0.1, 60: 0.1 },
      xgboost: { 15: 0.1, 30: 0.1, 60: 0.1 },
    },
    generatedAt: "2026-12-28T00:00:00Z",
  });
  assert.equal(onlyLocked.status, "test_locked");
  assert.deepEqual(onlyLocked.archive, {
    records: 0,
    okRecords: 0,
    firstIssue: null,
    lastIssue: null,
  });
  assert.deepEqual(onlyLocked.omni, { years: [], firstAl: null, lastAl: null });
  assert.deepEqual(onlyLocked.observedOnsets, []);
});
