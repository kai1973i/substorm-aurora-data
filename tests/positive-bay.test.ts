import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzePositiveBay,
  checkPositiveBayEvents,
  detectPositiveBayEvents,
  isNightSector,
  localMinutesOfDay,
  nextNightSectorStartMs,
  POSITIVE_BAY_DISPLAY_MINUTES,
  POSITIVE_BAY_EVENT_MIN_STATIONS,
  POSITIVE_BAY_HINT_FINALIZE_MINUTES,
  POSITIVE_BAY_HINT_LOOKBACK_MINUTES,
  POSITIVE_BAY_STATIONS,
  POSITIVE_BAY_THRESHOLD_NT,
  positiveBayHintsInWindow,
  positiveBayState,
  summarizePositiveBayDay,
  utcDayKey,
  utcDayStartMs,
  type PositiveBayHint,
  type PositiveBayStationSeries,
} from "../src/lib/positive-bay.ts";

const MINUTE = 60_000;

interface Bump {
  code: string;
  fromMs: number;
  toMs: number;
  amp: number;
}

function flatSeries(
  endMs: number,
  minutes: number,
  value = 1000,
  bump?: Bump | Bump[],
): PositiveBayStationSeries[] {
  const startMs = Math.floor(endMs / MINUTE) * MINUTE - (minutes - 1) * MINUTE;
  const bumps = bump ? (Array.isArray(bump) ? bump : [bump]) : [];
  const out: PositiveBayStationSeries[] = [];
  for (const meta of POSITIVE_BAY_STATIONS) {
    const times: number[] = [];
    const x: number[] = [];
    for (let i = 0; i < minutes; i++) {
      const t = startMs + i * MINUTE;
      let amp = 0;
      for (const b of bumps) {
        if (b.code === meta.code && t >= b.fromMs && t < b.toMs) amp += b.amp;
      }
      times.push(t);
      x.push(value + amp);
    }
    out.push({ code: meta.code, times, x });
  }
  return out;
}

test("station list has seven middle-latitude GIN observatories including Honolulu", () => {
  assert.deepEqual(
    POSITIVE_BAY_STATIONS.map((s) => s.code),
    ["NGK", "DOU", "FRD", "BOU", "KAK", "CNB", "HON"],
  );
  assert.equal(POSITIVE_BAY_EVENT_MIN_STATIONS, 2);
});

test("night sector uses local mean time and handles west longitudes", () => {
  const t = Date.parse("2026-06-01T00:00:00Z");
  assert.ok(Math.abs(localMinutesOfDay(12.68, t) - 50.72) < 1e-6);
  assert.ok(Math.abs(localMinutesOfDay(-77.37, t) - 1130.52) < 1e-6);
  assert.equal(isNightSector(12.68, t), true); // NGK 00:51 local
  assert.equal(isNightSector(4.6, t), true); // DOU 00:18 local
  assert.equal(isNightSector(-77.37, t), false); // FRD 18:51 local (not 00:00-08:00)
  assert.equal(isNightSector(-105.24, t), false); // BOU 16:59 local
  assert.equal(isNightSector(140.19, t), false); // KAK 09:21 local
  assert.equal(isNightSector(149.37, t), false); // CNB 09:57 local
  const later = Date.parse("2026-06-01T06:00:00Z");
  assert.equal(isNightSector(-77.37, later), true); // FRD 00:51 local
  assert.equal(isNightSector(-105.24, later), true); // BOU 00:59 local
  // Wider night sector 20-04 local time.
  assert.equal(isNightSector(12.68, Date.parse("2026-06-01T18:51:00Z")), false); // NGK 19:41
  assert.equal(isNightSector(12.68, Date.parse("2026-06-01T19:10:00Z")), true); // NGK 20:00
  assert.equal(isNightSector(12.68, Date.parse("2026-06-01T03:08:00Z")), true); // NGK 03:58
  assert.equal(isNightSector(12.68, Date.parse("2026-06-01T03:10:00Z")), false); // NGK 04:00
  // HON (158 W) enters the night sector at 20:00 local = 06:32 UTC.
  assert.equal(isNightSector(-158.0, Date.parse("2026-06-01T06:31:00Z")), false);
  assert.equal(isNightSector(-158.0, Date.parse("2026-06-01T06:33:00Z")), true);
  const startKak = nextNightSectorStartMs(140.19, Date.parse("2026-06-01T00:00:00Z"));
  assert.ok(Math.abs(startKak - Date.parse("2026-06-01T10:39:00Z")) < 60_000); // KAK 20:00 local
  const localAtStart = localMinutesOfDay(140.19, startKak);
  assert.ok(localAtStart >= 1199.5 && localAtStart < 1201);
  const startNow = nextNightSectorStartMs(12.68, Date.parse("2026-06-01T00:00:00Z"));
  assert.equal(startNow, Date.parse("2026-06-01T00:00:00Z")); // already in night sector
});

test("positive bay in the night sector raises the index and starts one event", () => {
  const endMs = Date.parse("2026-06-01T02:00:00Z");
  const fromMs = Date.parse("2026-05-31T23:00:00Z");
  const series = flatSeries(endMs, 360, 1000, {
    code: "NGK",
    fromMs,
    toMs: fromMs + 60 * MINUTE,
    amp: 20,
  });
  const a = analyzePositiveBay(series, endMs);
  assert.equal(a.lastValidIndex, a.times.length - 1);
  const idx = a.times.indexOf(fromMs + 10 * MINUTE);
  assert.ok(idx > 0);
  assert.ok(Math.abs((a.index[idx] ?? 0) - 20) < 1e-6);
  assert.equal(a.peakStation[idx], "NGK");
  // Only one strong station: no event until a second station reaches 15 nT.
  assert.equal(a.strongStationCount[idx], 1);
  assert.equal(a.events.length, 0);
  assert.equal(a.stationCount[idx], 2); // NGK and DOU are in the night sector
  assert.ok(a.usedStations.includes("NGK"));
  const two = flatSeries(endMs, 360, 1000, [
    { code: "NGK", fromMs, toMs: fromMs + 60 * MINUTE, amp: 20 },
    { code: "DOU", fromMs, toMs: fromMs + 30 * MINUTE, amp: 18 },
  ]);
  const b = analyzePositiveBay(two, endMs);
  // One event only, even though the bay stays above the threshold for 60 min.
  assert.deepEqual(b.events, [fromMs]);
  assert.equal(b.strongStationCount[idx], 2);
  assert.deepEqual(b.eventDetails[0], {
    time: fromMs,
    peakNt: 20,
    strongStations: 2,
    nightStations: 2,
  });
});

test("station outside the night sector does not contribute to the index", () => {
  const endMs = Date.parse("2026-05-31T13:00:00Z");
  const fromMs = Date.parse("2026-05-31T12:00:00Z");
  const series = flatSeries(endMs, 360, 1000, {
    code: "NGK",
    fromMs,
    toMs: fromMs + 20 * MINUTE,
    amp: 30,
  });
  const a = analyzePositiveBay(series, endMs);
  const idx = a.times.indexOf(fromMs + 5 * MINUTE);
  assert.ok(idx > 0);
  assert.ok(a.index[idx] !== null);
  assert.ok(Math.abs(a.index[idx] ?? 99) < 1e-6, `expected 0 nT, got ${a.index[idx]}`);
  assert.equal(a.events.length, 0);
});

test("below-threshold bays do not start an event", () => {
  const endMs = Date.parse("2026-06-01T02:00:00Z");
  const fromMs = Date.parse("2026-05-31T23:00:00Z");
  const series = flatSeries(endMs, 360, 1000, {
    code: "NGK",
    fromMs,
    toMs: fromMs + 20 * MINUTE,
    amp: POSITIVE_BAY_THRESHOLD_NT - 5,
  });
  const a = analyzePositiveBay(series, endMs);
  assert.equal(a.events.length, 0);
});

test("event detection has a 30-minute refractory period and new crossings", () => {
  const t0 = Date.parse("2026-06-01T00:00:00Z");
  const times = Array.from({ length: 90 }, (_, i) => t0 + i * MINUTE);
  const values: (number | null)[] = new Array(90).fill(0);
  for (let i = 10; i <= 20; i++) values[i] = 20;
  for (let i = 25; i <= 30; i++) values[i] = 20; // within 30 min -> ignored
  for (let i = 45; i <= 50; i++) values[i] = 20; // 35 min after first -> new event
  assert.deepEqual(detectPositiveBayEvents(times, values), [times[10], times[45]]);
});

test("state reports active within 30 minutes and inactive after decay", () => {
  const endActive = Date.parse("2026-05-31T23:10:00Z");
  const fromMs = Date.parse("2026-05-31T23:00:00Z");
  const series = flatSeries(endActive, 360, 1000, [
    { code: "NGK", fromMs, toMs: fromMs + 5 * MINUTE, amp: 20 },
    { code: "DOU", fromMs, toMs: fromMs + 5 * MINUTE, amp: 18 },
  ]);
  const active = positiveBayState(analyzePositiveBay(series, endActive), endActive);
  assert.equal(active.lastEvent, fromMs);
  assert.equal(active.elevated, false);
  assert.equal(active.active, true);
  assert.ok(active.eventAgeMinutes !== null && active.eventAgeMinutes === 10);
  assert.equal(active.recentEvents.length, 1);

  const endLater = Date.parse("2026-05-31T23:40:00Z");
  const seriesLater = flatSeries(endLater, 360, 1000, {
    code: "NGK",
    fromMs,
    toMs: fromMs + 5 * MINUTE,
    amp: 20,
  });
  const inactive = positiveBayState(analyzePositiveBay(seriesLater, endLater), endLater);
  assert.equal(inactive.elevated, false);
  assert.equal(inactive.active, false);
  assert.ok(POSITIVE_BAY_DISPLAY_MINUTES >= 180);
});

test("missing recent station data leaves a gap instead of inventing values", () => {
  const endMs = Date.parse("2026-06-01T02:00:00Z");
  const series = flatSeries(endMs, 360, 1000);
  // Drop the last 20 minutes for every station.
  const truncated = series.map((s) => ({
    ...s,
    times: s.times.slice(0, -20),
    x: s.x.slice(0, -20),
  }));
  const a = analyzePositiveBay(truncated, endMs);
  const last20 = a.times.slice(-20);
  assert.ok(last20.every((_, j) => a.index[a.times.length - 20 + j] === null));
  const state = positiveBayState(a, endMs);
  assert.equal(state.indexNow, 0);
  assert.equal(state.active, false);
  assert.ok(state.ageMinutes !== null && Math.round(state.ageMinutes) === 20);
});

test("fixed hit window is 30 minutes and includes both ends", () => {
  assert.equal(POSITIVE_BAY_HINT_LOOKBACK_MINUTES, 30);
  assert.equal(POSITIVE_BAY_HINT_FINALIZE_MINUTES, 30);
  const event = Date.parse("2026-06-01T12:00:00Z");
  const hints: PositiveBayHint[] = [
    { time: event - 30 * MINUTE, kind: "onset" },
    { time: event, kind: "ground" },
    { time: event - 30 * MINUTE - 1, kind: "onset" },
    { time: event + 1, kind: "ground" },
  ];
  const inside = positiveBayHintsInWindow(event, hints);
  assert.deepEqual(
    inside.map((h) => [h.kind, h.time]),
    [
      ["onset", event - 30 * MINUTE],
      ["ground", event],
    ],
  );
});

test("event check labels matched, unmatched and pending by source coverage and age", () => {
  const event = Date.parse("2026-06-01T12:00:00Z");
  const hint: PositiveBayHint = { time: event - 10 * MINUTE, kind: "onset", detail: "LightGBM 15 min 27 %" };
  const base = {
    onsetChecked: true,
    groundChecked: true,
    groundCoverEndMs: event + 30 * MINUTE,
    nowMs: event + 30 * MINUTE,
  };
  const matched = checkPositiveBayEvents([event], [hint], base);
  assert.equal(matched[0].status, "matched");
  assert.equal(matched[0].matched, true);
  assert.equal(matched[0].hints[0].detail, "LightGBM 15 min 27 %");

  const later = { ...base, nowMs: event + 70 * MINUTE, groundCoverEndMs: event + 70 * MINUTE };
  assert.equal(
    checkPositiveBayEvents([event + 25 * MINUTE], [hint], later)[0].status,
    "unmatched",
  );

  const pendingAge = checkPositiveBayEvents([event], [hint], { ...base, nowMs: event + 30 * MINUTE - 1 });
  assert.equal(pendingAge[0].status, "matched"); // a found hint is already valid

  const noHint = checkPositiveBayEvents([event], [], base);
  assert.equal(noHint[0].status, "unmatched");
  assert.equal(noHint[0].matched, false);

  assert.equal(
    checkPositiveBayEvents([event], [], { ...base, nowMs: event + 30 * MINUTE - 1 })[0].status,
    "pending",
  );
  assert.equal(
    checkPositiveBayEvents([event], [], { ...base, onsetChecked: false })[0].status,
    "pending",
  );
  assert.equal(
    checkPositiveBayEvents([event], [], { ...base, groundChecked: false })[0].status,
    "pending",
  );
  assert.equal(
    checkPositiveBayEvents([event], [], { ...base, groundCoverEndMs: event + 30 * MINUTE - 1 })[0].status,
    "pending",
  );
});

test("day count uses the UTC calendar day and keeps pending separate", () => {
  const day = Date.parse("2026-06-01T00:00:00Z");
  assert.equal(utcDayStartMs(day + 23 * 60 * MINUTE), day);
  assert.equal(utcDayKey(day + 23 * 60 * MINUTE), "2026-06-01");
  const now = day + 23 * 60 * MINUTE + 40 * MINUTE;
  const checks = checkPositiveBayEvents(
    [day - MINUTE, day + 10 * MINUTE, day + 2 * 60 * MINUTE, day + 23 * 60 * MINUTE, day + 24 * 60 * MINUTE + MINUTE],
    [{ time: day + 5 * MINUTE, kind: "ground" }],
    { nowMs: now, onsetChecked: true, groundChecked: true, groundCoverEndMs: now },
  );
  // The first event is from the previous day, the last one from the next day.
  assert.deepEqual(summarizePositiveBayDay(checks, now), {
    dayStartMs: day,
    total: 3,
    matched: 1,
    unmatched: 2,
    pending: 0,
  });
});
