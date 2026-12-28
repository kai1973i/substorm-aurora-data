import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LIVE_GAP_FILL_DEFAULT_MINUTES,
  LIVE_SOURCE_MAX_AGE_MINUTES,
  buildLiveFiveMinuteGrid,
  buildLiveSourceForecast,
  buildLiveSourceSeries,
  fillShortGridGaps,
  selectLiveSource,
  type LiveSourcePair,
} from "../src/lib/live-source.ts";
import { runLegacyLivePipeline } from "../scripts/lib/legacy-live-pipeline.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIN = 60_000;
const STEP = 5 * MIN;
const BASE = Date.UTC(2026, 0, 10, 0, 0, 0); // safely before the locked test window

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function tag(ms: number): string {
  return iso(ms).replace(".000Z", "");
}

function magRow(
  t: number,
  source: string,
  active: boolean | undefined,
  values: { by?: number | null; bz?: number | null; bt?: number | null } = {},
): Record<string, unknown> {
  const row: Record<string, unknown> = {
    time_tag: tag(t),
    source,
    bt: values.bt !== undefined ? values.bt : 5,
    bx_gsm: 1,
    by_gsm: values.by !== undefined ? values.by : -2,
    bz_gsm: values.bz !== undefined ? values.bz : -3,
  };
  if (active !== undefined) row.active = active;
  return row;
}

function windRow(
  t: number,
  source: string,
  active: boolean | undefined,
  values: { v?: number | null; n?: number | null } = {},
): Record<string, unknown> {
  const row: Record<string, unknown> = {
    time_tag: tag(t),
    source,
    proton_speed: values.v !== undefined ? values.v : 400,
    proton_density: values.n !== undefined ? values.n : 5,
  };
  if (active !== undefined) row.active = active;
  return row;
}

/** Clean complete 5-minute rows for one allowed source. */
function sourceSeries(
  startMs: number,
  count: number,
  source: string,
  seed = 0,
): { times: number[]; mag: Record<string, unknown>[]; wind: Record<string, unknown>[] } {
  const times: number[] = [];
  const mag: Record<string, unknown>[] = [];
  const wind: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i++) {
    const t = startMs + i * STEP;
    times.push(t);
    const by = 1.5 + 1.2 * Math.sin((i + seed) / 7);
    const bz = -4 + 3 * Math.cos((i + seed) / 5);
    const v = 380 + 30 * Math.sin((i + seed) / 11);
    const n = 5 + 1.5 * Math.cos((i + seed) / 9);
    mag.push(magRow(t, source, true, { by, bz }));
    wind.push(windRow(t, source, true, { v, n }));
  }
  return { times, mag, wind };
}

test("source selection uses only active SOLAR1/ACE rows and ignores extreme inactive/forbidden rows", () => {
  const clean = sourceSeries(BASE, 70, "SOLAR1");
  const last = clean.times[clean.times.length - 1];
  const nowMs = last + 2 * MIN;
  const baseline = buildLiveSourceForecast(clean.mag, clean.wind, { nowMs });

  // Active ACE backup rows with extreme values exist during the whole period,
  // but SOLAR1 is fresh and primary, so ACE must not be touched.
  const ace = sourceSeries(BASE, 70, "ACE", 13).mag.map((row, i) => {
    const t = BASE + i * STEP;
    return {
      ...row,
      by_gsm: 500,
      bz_gsm: -500,
    };
  });
  const aceWind = sourceSeries(BASE, 70, "ACE", 13).wind.map((row) => ({
    ...row,
    proton_speed: 4000,
    proton_density: 100,
  }));

  const extraMag: Record<string, unknown>[] = [];
  const extraWind: Record<string, unknown>[] = [];
  // Forbidden active source DSCOVR with extreme values and newer timestamps.
  for (const source of ["DSCOVR"]) {
    const t = last + 30 * MIN;
    extraMag.push(magRow(t, source, true, { by: 900, bz: -900 }));
    extraWind.push(windRow(t, source, true, { v: 5000, n: 999 }));
  }
  // IMAP is allowed as backup, but SOLAR1 already fills these bins; extreme
  // IMAP rows in the same bins must never mix into or replace SOLAR1.
  extraMag.push(magRow(last, "IMAP", false, { by: 900, bz: -900 }));
  extraWind.push(windRow(last, "IMAP", false, { v: 5000, n: 999 }));
  // Unknown active source.
  extraMag.push(magRow(last + 35 * MIN, "MYSTERY", true, { by: 700, bz: -700 }));
  extraWind.push(windRow(last + 35 * MIN, "MYSTERY", true, { v: 4500, n: 500 }));
  // Inactive SOLAR1/ACE and a SOLAR1 row without an active field.
  extraMag.push(magRow(last + 40 * MIN, "SOLAR1", false, { by: 800, bz: -800 }));
  extraWind.push(windRow(last + 40 * MIN, "SOLAR1", false, { v: 4800, n: 800 }));
  extraMag.push(magRow(last + 45 * MIN, "ACE", false, { by: 800, bz: -800 }));
  extraWind.push(windRow(last + 45 * MIN, "SOLAR1", undefined, { v: 4700, n: 700 }));

  const mag = [...clean.mag, ...ace, ...extraMag];
  const wind = [...clean.wind, ...aceWind, ...extraWind];
  const full = buildLiveSourceForecast(mag, wind, { nowMs });

  assert.equal(full.source.id, "SOLAR1");
  assert.equal(full.source.name, "SOLAR-1");
  assert.equal(full.source.fallbackUsed, false);
  assert.equal(full.source.imapBackupUsed, false);
  assert.equal(full.source.aceBackupUsed, false);
  assert.equal(full.source.imapBackupBins, 0);
  assert.equal(full.source.aceBackupBins, 0);
  assert.equal(full.source.magLatest, iso(last));
  assert.equal(full.source.ignoredForbiddenRows, 2);
  assert.equal(full.source.ignoredUnknownRows, 2);
  assert.equal(full.source.ignoredInactiveRows, 4);
  assert.deepEqual(full.probability, baseline.probability);
  assert.deepEqual(full.current, baseline.current);
  assert.deepEqual(full.coupling, baseline.coupling);
  assert.deepEqual(full.probabilityTrend, baseline.probabilityTrend);
  assert.deepEqual(full.windmi, baseline.windmi);
  assert.deepEqual(full.oval, baseline.oval);
  assert.equal(full.seriesLength, baseline.seriesLength);
});

test("magnetometer and plasma are matched only within the same source", () => {
  const t0 = BASE;
  // SOLAR1 mag at t0 pairs with SOLAR1 wind at t0 + 1 min (same source, ±1 min),
  // never with an exact-minute ACE wind row.
  const mag = [magRow(t0, "SOLAR1", true, { by: 2, bz: -5 })];
  const wind = [
    windRow(t0, "ACE", true, { v: 3000, n: 99 }),
    windRow(t0 + MIN, "SOLAR1", true, { v: 410, n: 6 }),
  ];
  const selection = selectLiveSource(mag, wind);
  assert.equal(selection.source, "SOLAR1");
  assert.equal(selection.rows.length, 1);
  assert.equal(selection.rows[0].v, 410);
  assert.equal(selection.rows[0].n, 6);
  assert.equal(selection.rows[0].bz, -5);

  // SOLAR1 mag without SOLAR1 wind cannot use ACE wind; no complete pair exists.
  const magOnly = [
    magRow(t0, "SOLAR1", true),
    magRow(t0 + STEP, "SOLAR1", true),
  ];
  const aceWindOnly = [
    windRow(t0, "ACE", true, { v: 3000, n: 99 }),
    windRow(t0 + STEP, "ACE", true, { v: 3000, n: 99 }),
  ];
  const noPair = selectLiveSource(magOnly, aceWindOnly);
  assert.equal(noPair.source, null);
  assert.equal(noPair.rows.length, 0);
  assert.equal(noPair.referenceMs, null);

  // SOLAR1 mag at t0 with a missing dz value and ACE complete rows: ACE can be
  // the backup, but the unusable SOLAR1 row is never paired with ACE plasma.
  const incompletePrimary = [
    magRow(t0, "SOLAR1", true, { bz: null }),
    ...magOnly.slice(1),
  ];
  const aceBoth = [
    magRow(t0, "ACE", true, { bz: -7 }),
    windRow(t0, "ACE", true, { v: 420, n: 4 }),
  ];
  const fallback = selectLiveSource([...incompletePrimary, aceBoth[0]], [...aceWindOnly, aceBoth[1]]);
  assert.equal(fallback.source, "ACE");
  assert.equal(fallback.fallbackUsed, true);
  assert.equal(fallback.rows.length, 1);
  assert.equal(fallback.rows[0].bz, -7);
  assert.equal(fallback.rows[0].v, 420);
});

test("SOLAR1 stays primary up to 15 minutes behind ACE, then the fresh ACE backup takes over", () => {
  const primary = sourceSeries(BASE, 60, "SOLAR1");
  const primaryLast = primary.times[primary.times.length - 1];

  const aceAtBoundary = sourceSeries(primaryLast + 15 * MIN - 4 * STEP, 5, "ACE", 21);
  const boundary = buildLiveSourceSeries([...primary.mag, ...aceAtBoundary.mag], [...primary.wind, ...aceAtBoundary.wind], {
    nowMs: primaryLast + 16 * MIN,
  });
  assert.equal(boundary.selection.source, "SOLAR1");
  assert.equal(boundary.selection.fallbackUsed, false);
  assert.equal(boundary.selection.referenceMs, primaryLast);
  assert.equal(boundary.selection.rows.length, 60);
  assert.deepEqual(boundary.selection.rows.map((row) => row.t), primary.times);

  const aceNewer = sourceSeries(primaryLast + 20 * MIN - 4 * STEP, 5, "ACE", 21);
  const older = buildLiveSourceSeries([...primary.mag, ...aceNewer.mag], [...primary.wind, ...aceNewer.wind], {
    nowMs: primaryLast + 21 * MIN,
  });
  assert.equal(older.selection.source, "ACE");
  assert.equal(older.selection.fallbackUsed, true);
  assert.equal(older.selection.aceBackupUsed, true);
  assert.equal(older.selection.imapBackupUsed, false);
  assert.equal(older.selection.referenceMs, primaryLast + 20 * MIN);
  assert.equal(older.selection.rows.length, 64);
  const aceTail = older.selection.rows.slice(-4);
  assert.deepEqual(
    aceTail.map((row) => row.t),
    aceNewer.times.slice(1),
    "ACE fills the newer bins while SOLAR1 history stays as primary",
  );
  assert.ok(aceTail.every((row) => row.source === "ACE"));
  assert.equal(aceTail[0].bz, aceNewer.mag[1].bz_gsm);

  // Primary rows exist but are not usable; empty source -> no statement.
  const unusable = buildLiveSourceForecast(
    [magRow(BASE, "SOLAR1", true, { bz: null })],
    [windRow(BASE, "SOLAR1", true)],
    { nowMs: BASE + MIN },
  );
  assert.equal(unusable.source.id, null);
  assert.equal(unusable.probability, null);
  assert.match(unusable.probabilityError ?? "", /Keine nutzbare SWPC-Quelle/);
});

test("IMAP backup fills SOLAR-1 gaps, accepts inactive IMAP rows and marks the bins", () => {
  const primary = sourceSeries(BASE, 60, "SOLAR1");
  const gapIndexes = [20, 21, 22, 23];
  // Remove SOLAR1 rows in 4 bins (20 minutes). IMAP rows are inactive like SWPC.
  const keep = (i: number) => !gapIndexes.includes(i);
  const mag = primary.mag.filter((_, i) => keep(i));
  const wind = primary.wind.filter((_, i) => keep(i));
  for (const i of gapIndexes) {
    const t = primary.times[i];
    mag.push(magRow(t, "IMAP", false, { by: 9, bz: -8 }));
    wind.push(windRow(t, "IMAP", false, { v: 450, n: 7 }));
  }
  const last = primary.times[primary.times.length - 1];
  const forecast = buildLiveSourceForecast(mag, wind, { nowMs: last + MIN });
  assert.equal(forecast.source.id, "SOLAR1");
  assert.equal(forecast.source.fallbackUsed, false);
  assert.equal(forecast.source.imapBackupUsed, true);
  assert.equal(forecast.source.aceBackupUsed, false);
  assert.equal(forecast.source.imapBackupBins, 4);
  assert.ok(forecast.source.sourcesUsed.includes("SOLAR1"));
  assert.ok(forecast.source.sourcesUsed.includes("IMAP"));
  assert.ok(forecast.current);
  assert.ok(forecast.probability);
  assert.ok(forecast.warnings.some((w) => w.includes("IMAP-Backup")));
  const series = buildLiveSourceSeries(mag, wind, { nowMs: last + MIN });
  const gapIndex = series.grid.findIndex((bin) => bin.t === primary.times[gapIndexes[0]]);
  assert.ok(gapIndex >= 0);
  assert.equal(series.grid[gapIndex].by, 9);
  assert.equal(series.grid[gapIndex].v, 450);
  assert.equal(series.gridSources[gapIndex], "IMAP");

  // IMAP only (inactive rows): visible backup source, no SOLAR1 needed.
  const imapOnly = sourceSeries(BASE, 60, "IMAP", 5);
  const imapMag = imapOnly.mag.map((row) => ({ ...row, active: false }));
  const imapWind = imapOnly.wind.map((row) => ({ ...row, active: false }));
  const onlyForecast = buildLiveSourceForecast(imapMag, imapWind, {
    nowMs: imapOnly.times[imapOnly.times.length - 1] + MIN,
  });
  assert.equal(onlyForecast.source.id, "IMAP");
  assert.equal(onlyForecast.source.name, "IMAP");
  assert.equal(onlyForecast.source.fallbackUsed, true);
  assert.equal(onlyForecast.source.imapBackupUsed, true);
  assert.ok(onlyForecast.probability);
});

test("fixed 5-minute grid keeps gaps and fills only runs up to the configured limit", () => {
  const row = (t: number, by: number): LiveSourcePair => ({ t, by, bz: -1, v: 400, n: 5 });

  // Raw rows 10 minutes apart still produce every 5-minute slot.
  const sparse = buildLiveFiveMinuteGrid([row(BASE, 10), row(BASE + 2 * STEP, 20)], 0);
  assert.equal(sparse.length, 3);
  assert.equal(sparse[0].by, 10);
  assert.equal(sparse[1].t, BASE + STEP);
  assert.ok(Number.isNaN(sparse[1].by));
  assert.equal(sparse[2].by, 20);

  const filled = fillShortGridGaps(sparse, 10);
  assert.equal(filled.length, 3);
  assert.equal(filled[1].by, 10);

  // Six missing bins = 30 minutes: filled at 30, left empty at 20/10/0.
  const sixMissing = buildLiveFiveMinuteGrid(
    [row(BASE, 10), row(BASE + 7 * STEP, 20)],
    30,
  );
  assert.equal(sixMissing.length, 8);
  for (let i = 1; i <= 6; i++) {
    assert.equal(sixMissing[i].t, BASE + i * STEP);
    assert.equal(sixMissing[i].by, 10);
    assert.equal(sixMissing[i].bz, -1);
  }
  assert.equal(sixMissing[7].by, 20);
  for (const limit of [0, 10, 20]) {
    const grid = buildLiveFiveMinuteGrid([row(BASE, 10), row(BASE + 7 * STEP, 20)], limit);
    for (let i = 1; i <= 6; i++) {
      assert.ok(Number.isNaN(grid[i].by), `limit ${limit}: bin ${i} must stay empty`);
      assert.ok(Number.isNaN(grid[i].bz));
    }
  }

  // Seven missing bins = 35 minutes: longer than 30 minutes, so never filled.
  const sevenMissing = buildLiveFiveMinuteGrid(
    [row(BASE, 10), row(BASE + 8 * STEP, 20)],
    30,
  );
  assert.equal(sevenMissing.length, 9);
  for (let i = 1; i <= 7; i++) {
    assert.ok(Number.isNaN(sevenMissing[i].by));
    assert.ok(Number.isNaN(sevenMissing[i].v));
  }
  assert.equal(sevenMissing[8].by, 20);

  // Values are averaged only inside the same source bin.
  const averaged = buildLiveFiveMinuteGrid(
    [row(BASE + MIN, 10), row(BASE + 3 * MIN, 20)],
    30,
  );
  assert.equal(averaged.length, 1);
  assert.equal(averaged[0].by, 15);
  assert.equal(LIVE_GAP_FILL_DEFAULT_MINUTES, 30);
});

test("probability requires 49 consecutive valid bins ending at the newest bin", () => {
  const makePayloads = (removeIndices: number[], count: number) => {
    const series = sourceSeries(BASE, count, "SOLAR1");
    const keep = (i: number) => !removeIndices.includes(i);
    return {
      times: series.times,
      mag: series.mag.filter((_, i) => keep(i)),
      wind: series.wind.filter((_, i) => keep(i)),
    };
  };

  // 48 valid bins after a 35-minute gap: not enough.
  const gap = Array.from({ length: 7 }, (_, k) => 65 + k);
  const shortSuffix = makePayloads(gap, 120); // 65 before + 48 after
  const lastShort = shortSuffix.times[119];
  const seriesShort = buildLiveSourceSeries(shortSuffix.mag, shortSuffix.wind, {
    nowMs: lastShort + MIN,
  });
  assert.equal(seriesShort.contiguousBins, 48);
  assert.equal(seriesShort.probabilityBins, null);
  assert.ok(seriesShort.displayGrid.some((bin) => Number.isNaN(bin.by)));
  const forecastShort = buildLiveSourceForecast(shortSuffix.mag, shortSuffix.wind, {
    nowMs: lastShort + MIN,
  });
  assert.equal(forecastShort.probability, null);
  assert.equal(forecastShort.probabilityTrend, null);
  assert.match(forecastShort.probabilityError ?? "", /48 von mindestens 49/);
  assert.ok(forecastShort.warnings.some((w) => w.includes("Datenlücke")));

  // One more valid bin gives 49 consecutive bins -> probability is available.
  const enough = makePayloads(gap, 121);
  const lastEnough = enough.times[120];
  const seriesEnough = buildLiveSourceSeries(enough.mag, enough.wind, {
    nowMs: lastEnough + MIN,
  });
  assert.equal(seriesEnough.contiguousBins, 49);
  assert.equal(seriesEnough.probabilityBins?.length, 49);
  const forecastEnough = buildLiveSourceForecast(enough.mag, enough.wind, {
    nowMs: lastEnough + MIN,
  });
  assert.ok(forecastEnough.probability);
  assert.equal(forecastEnough.probabilityError, null);

  // A 30-minute gap inside the suffix is filled with limit 30, but breaks the
  // series at limit 20 (only 4 of 6 bins allowed).
  const gap6 = Array.from({ length: 6 }, (_, k) => 100 + k); // 100..105
  const payload6 = makePayloads(gap6, 121); // valid suffix after gap: 106..120 = 15 bins
  const last6 = payload6.times[120];
  const fill30 = buildLiveSourceSeries(payload6.mag, payload6.wind, {
    nowMs: last6 + MIN,
    maxGapFillMinutes: 30,
  });
  assert.equal(fill30.contiguousBins, 85); // whole 7-h display window after filling bins 100..105
  assert.ok(fill30.probabilityBins);
  const fill20 = buildLiveSourceSeries(payload6.mag, payload6.wind, {
    nowMs: last6 + MIN,
    maxGapFillMinutes: 20,
  });
  assert.equal(fill20.contiguousBins, 15);
  assert.equal(fill20.probabilityBins, null);
  assert.ok(Number.isNaN(fill20.grid[102].by));
});

test("stale or missing source suppresses the main probability", () => {
  const series = sourceSeries(BASE, 60, "SOLAR1");
  const last = series.times[series.times.length - 1];
  const fresh = buildLiveSourceForecast(series.mag, series.wind, {
    nowMs: last + LIVE_SOURCE_MAX_AGE_MINUTES * MIN,
  });
  assert.equal(fresh.source.stale, false);
  assert.ok(fresh.probability);
  assert.equal(fresh.source.dataAgeMinutes, LIVE_SOURCE_MAX_AGE_MINUTES);

  const stale = buildLiveSourceForecast(series.mag, series.wind, {
    nowMs: last + LIVE_SOURCE_MAX_AGE_MINUTES * MIN + 1,
  });
  assert.equal(stale.source.id, "SOLAR1");
  assert.equal(stale.source.stale, true);
  assert.equal(stale.source.dataAgeMinutes, LIVE_SOURCE_MAX_AGE_MINUTES + 1);
  assert.equal(stale.probability, null);
  assert.equal(stale.probabilityTrend, null);
  assert.match(stale.probabilityError ?? "", /SWPC-Daten veraltet/);
  assert.match(stale.probabilityError ?? "", /16 min alt \(Grenze 15 min\)/);
  assert.ok(stale.warnings.some((w) => w.includes("SWPC-Daten veraltet")));

  const forbiddenOnly = buildLiveSourceForecast(
    [magRow(BASE, "DSCOVR", true)],
    [windRow(BASE, "DSCOVR", true)],
    { nowMs: BASE + MIN },
  );
  assert.equal(forbiddenOnly.source.id, null);
  assert.equal(forbiddenOnly.source.name, "Keine zulässige Quelle");
  assert.equal(forbiddenOnly.source.magLatest, null);
  assert.equal(forbiddenOnly.current, null);
  assert.equal(forbiddenOnly.windmi, null);
  assert.equal(forbiddenOnly.oval, null);
  assert.equal(forbiddenOnly.probability, null);
  assert.match(forbiddenOnly.probabilityError ?? "", /Keine nutzbare SWPC-Quelle/);
  assert.equal(forbiddenOnly.source.ignoredForbiddenRows, 2);
});

test("complete single-source data matches the legacy pipeline exactly", () => {
  const hours = 49;
  const count = hours * 12 + 1;
  const clean = sourceSeries(BASE, count, "SOLAR1", 3);
  const last = clean.times[clean.times.length - 1];
  const nowMs = last + MIN;
  const legacy = runLegacyLivePipeline(clean.mag, clean.wind);
  const current = buildLiveSourceForecast(clean.mag, clean.wind, { nowMs });
  const series = buildLiveSourceSeries(clean.mag, clean.wind, { nowMs });

  assert.equal(legacy.seriesLength, 85);
  assert.equal(current.seriesLength, legacy.seriesLength);
  assert.equal(series.displayBins.length, legacy.bins.length);
  assert.deepEqual(series.displayBins, legacy.bins);
  assert.deepEqual(series.historyBins, legacy.history);
  assert.deepEqual(current.current, legacy.current);
  assert.equal(current.delayMinutes, legacy.delayMinutes);
  assert.deepEqual(current.coupling, legacy.coupling);
  assert.deepEqual(current.probability, legacy.probability);
  assert.deepEqual(current.probabilityTrend, legacy.probabilityTrend);
  assert.deepEqual(current.windmi, legacy.windmi);
  assert.deepEqual(current.oval, legacy.oval);
  assert.deepEqual(current.warnings, legacy.warnings);
  assert.equal(series.contiguousBins, 85);
  assert.equal(current.contiguousBins, 85);
});

test("live source validation refuses dates inside the locked test window before any fetch", () => {
  const dir = mkdtempSync(join(tmpdir(), "live-source-validation-lock-"));
  try {
    for (const args of [
      ["--start", "2026-11-01"],
      ["--start", "2026-10-31", "--days", "2"],
    ]) {
      const out = join(dir, "report.json");
      const run = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          join(ROOT, "scripts/validate-live-source.mts"),
          ...args,
          "--out",
          out,
        ],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, LIVE_SOURCE_VALIDATION_NO_FETCH: "1" } },
      );
      assert.notEqual(run.status, 0, `must reject ${args.join(" ")}`);
      assert.match(`${run.stdout}\n${run.stderr}`, /Testfenster/);
      assert.equal(existsSync(out), false);
    }
    const source = readFileSync(join(ROOT, "scripts/validate-live-source.mts"), "utf8");
    assert.doesNotMatch(source, /omni_min202611/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
