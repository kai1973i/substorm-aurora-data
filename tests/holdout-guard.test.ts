import test from "node:test";
import assert from "node:assert/strict";
import {
  HOLDOUT_END_EXCLUSIVE,
  HOLDOUT_END_MS,
  HOLDOUT_START,
  HOLDOUT_START_MS,
  intervalOverlapsHoldout,
  segmentsOutsideHoldout,
} from "../src/lib/holdout-guard.ts";

test("holdout guard uses the confirmed half-open UTC boundary", () => {
  assert.equal(HOLDOUT_START, "2026-11-01T00:00:00Z");
  assert.equal(HOLDOUT_END_EXCLUSIVE, "2027-11-01T00:00:00Z");
  assert.equal(HOLDOUT_START_MS, Date.parse("2026-11-01T00:00:00Z"));
  assert.equal(HOLDOUT_END_MS, Date.parse("2027-11-01T00:00:00Z"));

  assert.equal(intervalOverlapsHoldout(
    Date.parse("2027-10-31T23:59:00Z"),
    Date.parse("2027-11-01T00:00:00Z"),
  ), true, "31 Oct 23:59 UTC must remain locked");
  assert.equal(intervalOverlapsHoldout(
    Date.parse("2027-11-01T00:00:00Z"),
    Date.parse("2027-11-01T00:01:00Z"),
  ), false, "1 Nov 00:00 UTC is the exclusive unlock boundary");
});

test("holdout guard splits yearly intervals into fail-closed segments", () => {
  assert.deepEqual(
    segmentsOutsideHoldout(
      Date.parse("2026-01-01T00:00:00Z"),
      Date.parse("2028-01-01T00:00:00Z"),
    ),
    [
      [Date.parse("2026-01-01T00:00:00Z"), HOLDOUT_START_MS],
      [HOLDOUT_END_MS, Date.parse("2028-01-01T00:00:00Z")],
    ],
  );

  assert.deepEqual(
    segmentsOutsideHoldout(
      Date.parse("2027-10-31T23:59:00Z"),
      HOLDOUT_END_MS,
    ),
    [],
  );

  assert.equal(intervalOverlapsHoldout(NaN, HOLDOUT_END_MS), true);
  assert.deepEqual(segmentsOutsideHoldout(NaN, HOLDOUT_END_MS), []);
  assert.deepEqual(
    segmentsOutsideHoldout(HOLDOUT_END_MS, HOLDOUT_END_MS + 60_000),
    [[HOLDOUT_END_MS, HOLDOUT_END_MS + 60_000]],
  );
});
