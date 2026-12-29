import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeRing,
  RING_MIN_STATIONS,
  RING_ONSET_CONFIRM_DROP_NT,
  RING_ONSET_CONFIRM_STATIONS,
  type RingStationSeries,
} from "../src/lib/ground-substorm.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const catalog = JSON.parse(readFileSync(join(ROOT, "public/data/ground-ring-stations.json"), "utf8")) as {
  schema: string;
  historical2016: { code: string; geomagLatitude: number }[];
  live: { code: string; geomagLatitude: number; source: string; role: string }[];
};
const MINUTE = 60_000;

test("ground ring station catalog separates historical test data and live data", () => {
  assert.equal(catalog.schema, "ground-ring-stations/1");
  assert.deepEqual(
    catalog.historical2016.map((station) => station.code),
    ["CMO", "YKC", "FCC", "NAQ", "ABK", "LYC", "SOD"],
  );
  assert.deepEqual(
    catalog.live.map((station) => station.code),
    ["CMO", "YKC02", "FCC", "FCC02", "SNK", "NAQ", "ABK", "LYC", "SOD"],
  );
  assert.equal(catalog.live.filter((station) => station.source === "bgs").length, 5);
  assert.equal(catalog.live.filter((station) => station.source === "nrcan").length, 4);
  assert.equal(catalog.live.some((station) => station.code === "YKC"), false);
  const reserve = catalog.live.find((station) => station.role === "reserve");
  assert.equal(reserve?.code, "FCC02");
  assert.equal(new Set(catalog.live.map((station) => station.code)).size, catalog.live.length);
  for (const station of catalog.live) {
    assert.ok(station.geomagLatitude >= 62.9 && station.geomagLatitude <= 68.9);
  }
});

function flatSeries(code: string, endMs: number, minutes: number, drop?: { at: number; amount: number }): RingStationSeries {
  const startMs = endMs - (minutes - 1) * MINUTE;
  const times = Array.from({ length: minutes }, (_, i) => startMs + i * MINUTE);
  const x = times.map((t, i) => {
    if (!drop) return 10_000;
    const index = Math.round((t - startMs) / MINUTE);
    if (index < drop.at) return 10_000;
    // Drop quickly over three minutes, then stay low for the 26-minute confirmation window.
    const ramp = Math.min(1, (index - drop.at + 1) / 3);
    return 10_000 - drop.amount * ramp;
  });
  assert.equal(x.length, times.length);
  return { code, times, x };
}

function onsetRing(dropping: string[]): number[] {
  const end = Date.parse("2016-01-01T06:00:00Z");
  const minutes = 360;
  const start = end - (minutes - 1) * MINUTE;
  const dropAt = Math.round((Date.parse("2016-01-01T05:00:00Z") - start) / MINUTE);
  const codes = ["CMO", "YKC02", "FCC", "FCC02", "SNK", "NAQ", "ABK", "LYC", "SOD"];
  const series = codes.map((code) =>
    flatSeries(code, end, minutes, dropping.includes(code) ? { at: dropAt, amount: 180 } : undefined),
  );
  return analyzeRing(series, end).onsets;
}

test("a single-station drop does not trigger a ring onset", () => {
  assert.equal(RING_ONSET_CONFIRM_STATIONS, 2);
  assert.equal(RING_ONSET_CONFIRM_DROP_NT, 15);
  assert.equal(RING_MIN_STATIONS, 3);
  assert.deepEqual(onsetRing(["FCC"]), []);
});

test("two stations dropping together confirm a ring onset", () => {
  const onsets = onsetRing(["FCC", "FCC02"]);
  assert.deepEqual(onsets, [Date.parse("2016-01-01T04:59:00Z")]);
});
