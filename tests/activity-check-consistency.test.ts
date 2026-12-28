import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readJson = (path: string) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as Record<string, unknown>;

const check = readJson("../public/data/activity-check.json") as {
  schema: string;
  generatedFrom: string;
  testWindow: { locked: boolean; evaluated: boolean; start: string; endExclusive: string };
  horizons: Record<
    string,
    {
      blocks: number;
      evaluatedRows: number;
      folds: Array<{ fold: number; beta: number | null; meanBiasFraction: number }>;
      results: Record<string, { overall: { rmse_nt: number; bias_fraction: number }; topDecileBiasFraction: number | null }>;
    }
  >;
};
const manifest = readJson("../public/models/activity/live_models.json") as {
  evaluation: { live_domain: { models: Record<string, unknown>; rows_evaluated: number } };
  tail_map: { horizon_minutes: number; model_name: string; threshold_nt: number; beta: number; monotone: boolean; zero_clipped_rows: number };
};
const verification = readJson("../public/data/activity-verification.json") as {
  schema: string;
  status: string;
  testWindow: { locked: boolean };
};

test("activity check data is consistent with the shipped manifest and excludes the locked test window", () => {
  assert.equal(check.schema, "activity-check/1");
  assert.equal(check.testWindow.locked, true);
  assert.equal(check.testWindow.evaluated, false);
  assert.equal(check.testWindow.start, "2026-11-01T00:00:00Z");
  assert.equal(check.horizons.h60.blocks, 4);
  assert.equal(check.horizons.h60.evaluatedRows, 78813);
  assert.equal(check.horizons.h60.folds.length, 3);
  assert.equal(check.horizons.h30.folds.length, 3);
  assert.ok(!/workspace|\.tmp|omni_min|\.asc/i.test(JSON.stringify(check)));

  const hinge = check.horizons.h60.results.tweedie15_tail_hinge_200_forward;
  assert.ok(hinge);
  assert.ok(Math.abs(hinge.overall.bias_fraction - 0.1379) < 0.001);
  assert.ok(Math.abs((hinge.topDecileBiasFraction ?? 0) + 0.129) < 0.002);

  const betas = check.horizons.h60.folds.map((fold) => fold.beta ?? 0);
  assert.ok(Math.abs(manifest.tail_map.beta - 0.78256757) < 1e-8);
  assert.ok(manifest.tail_map.beta > Math.max(...betas), "full-calibration fit lies above the forward-fold range");
  assert.ok(Math.min(...betas) >= 0.66 && Math.max(...betas) <= 0.74);
  assert.equal(manifest.tail_map.horizon_minutes, 60);
  assert.equal(manifest.tail_map.model_name, "tweedie15");
  assert.equal(manifest.tail_map.threshold_nt, 200);
  assert.equal(manifest.tail_map.monotone, true);
  assert.equal(manifest.tail_map.zero_clipped_rows, 0);

  assert.equal(manifest.evaluation.live_domain.rows_evaluated, 192578);
  for (const key of [
    "h30_tweedie15",
    "h30_quantile75_full",
    "h60_tweedie15",
    "h60_tweedie15_tail_hinge_200",
    "h60_quantile75_full",
  ]) {
    assert.ok(manifest.evaluation.live_domain.models[key], `live domain metrics for ${key}`);
  }

  assert.equal(verification.schema, "activity-verification/1");
  assert.equal(verification.testWindow.locked, true);
  assert.ok(["no_archive", "test_locked", "ok", "omni_unavailable"].includes(verification.status));
});
