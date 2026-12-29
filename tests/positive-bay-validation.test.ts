import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  POSITIVE_BAY_EVENT_MIN_STATIONS,
  POSITIVE_BAY_NIGHT_END_HOUR,
  POSITIVE_BAY_NIGHT_START_HOUR,
  POSITIVE_BAY_STATIONS,
  POSITIVE_BAY_THRESHOLD_NT,
  POSITIVE_BAY_VALIDATION,
} from "../src/lib/positive-bay.ts";
import { HOLDOUT_START_MS } from "../src/lib/holdout-guard.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const raw = JSON.parse(
  readFileSync(`${ROOT}/public/data/validation-positive-bay.json`, "utf8"),
) as {
  schema: string;
  method: {
    stations: string[];
    minStationsForEvent: number;
    thresholdsNt: number[];
    testWindow: string;
  };
  periods: Record<
    string,
    {
      start: string;
      endExclusive: string;
      thresholdNt: number;
      minStations: number;
      nightSector: string;
      stations: string[];
      thresholds: { thresholdNt: number }[];
      stationRules: { minStations: number }[];
      variants: { label: string }[];
      confirmedShare: number;
      pbiValidShare: number;
    }
  >;
};

test("positive bay validation JSON matches the live core rule", () => {
  assert.equal(raw.schema, "positive-bay-validation/1");
  const codes = POSITIVE_BAY_STATIONS.map((s) => s.code);
  assert.deepEqual([...raw.method.stations].sort(), [...codes].sort());
  assert.deepEqual(
    raw.periods.mayOct2026.stations.slice().sort(),
    [...codes].sort(),
  );
  assert.equal(raw.periods.mayOct2026.minStations, POSITIVE_BAY_EVENT_MIN_STATIONS);
  assert.equal(raw.method.minStationsForEvent, POSITIVE_BAY_EVENT_MIN_STATIONS);
  assert.equal(raw.periods.mayOct2026.thresholdNt, POSITIVE_BAY_THRESHOLD_NT);
  assert.equal(
    raw.periods.mayOct2026.nightSector,
    `${POSITIVE_BAY_NIGHT_START_HOUR}–${String(POSITIVE_BAY_NIGHT_END_HOUR).padStart(2, "0")}`,
  );
  assert.deepEqual(raw.method.thresholdsNt, [10, 15, 20, 25]);
  assert.deepEqual(
    raw.periods.mayOct2026.thresholds.map((r) => r.thresholdNt),
    [10, 15, 20, 25],
  );
  assert.deepEqual(
    raw.periods.mayOct2026.stationRules.map((r) => r.minStations),
    [1, 2, 3],
  );
  assert.ok(raw.periods.mayOct2026.variants.some((v) => v.label.startsWith("Gewählt")));
});

test("positive bay validation uses only periods before the locked test window", () => {
  for (const period of Object.values(raw.periods)) {
    assert.ok(Date.parse(period.start) < HOLDOUT_START_MS);
    assert.ok(Date.parse(period.endExclusive) <= HOLDOUT_START_MS);
    assert.ok(period.confirmedShare > 0 && period.confirmedShare < 1);
    assert.ok(period.pbiValidShare > 0.9 && period.pbiValidShare < 1);
  }
  // The core constant mirrors the chosen period numbers.
  assert.equal(raw.periods.mayOct2026.confirmedShare, POSITIVE_BAY_VALIDATION.mayOct2026.confirmedShare);
  assert.equal(raw.periods.mayOct2026.pbiValidShare, POSITIVE_BAY_VALIDATION.mayOct2026.pbiValidShare);
  assert.equal(raw.periods.mayOct2025.confirmedShare, POSITIVE_BAY_VALIDATION.mayOct2025.confirmedShare);
});
