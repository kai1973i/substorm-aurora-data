/**
 * Live forecast pipeline: NOAA SWPC real-time solar wind
 * -> strict single-source selection -> fixed 5-minute series
 * -> WINDMI nowcast + probabilistic onset probability (model 3.0.0).
 *
 * Data sources (public, no key):
 *   https://services.swpc.noaa.gov/json/rtsw/rtsw_mag_1m.json
 *   https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json
 *
 * Source policy, 5-minute grid, freshness gate and all model calculations live
 * in the pure module ./live-source.ts. SOLAR-1 is primary; IMAP backup fills
 * missing SOLAR-1 5-minute bins (marked), ACE is the last-resort backup. One
 * source per bin; DSCOVR and unknown sources are never used. Model 3.0.0
 * weights and features are unchanged.
 *
 * Times from SWPC are UTC at the spacecraft (L1). Solar wind needs about
 * 30-60 min to reach the magnetopause; delayMinutes gives the current estimate.
 */
import { buildOnsetLiveData, type OnsetLiveDataResult } from "./substorm-onset.ts";
import {
  buildLiveSourceForecast,
  type LiveSourceForecastCore,
} from "./live-source.ts";

const MAG_URL = "https://services.swpc.noaa.gov/json/rtsw/rtsw_mag_1m.json";
const WIND_URL = "https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json";

export interface LiveForecast extends LiveSourceForecastCore {
  fetchedAt: string;
  /** Frozen v5 onset tile: SOLAR-1/IMAP/ACE 1-min raw rows or the source-policy error. */
  onset: OnsetLiveDataResult;
}

let cache: { at: number; data: LiveForecast } | null = null;
const TTL_MS = 45_000;

async function fetchJson(url: string, timeoutMs = 12_000): Promise<unknown> {
  const res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} für ${url}`);
  return await res.json();
}

export async function getLiveForecast(force = false, nowMs = Date.now()): Promise<LiveForecast> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.data;

  const [mag, wind] = await Promise.all([
    fetchJson(MAG_URL),
    fetchJson(WIND_URL),
  ]);
  if (!Array.isArray(mag) || mag.length === 0) throw new Error("Keine Magnetfelddaten von NOAA SWPC");
  if (!Array.isArray(wind) || wind.length === 0) throw new Error("Keine Plasmadaten von NOAA SWPC");

  // Onset and activity tiles use their own 1-minute source selection on the
  // same raw payloads. The 5-minute main pipeline below selects its single
  // source, grid and model inputs in live-source.ts; nothing is mixed.
  const onset = buildOnsetLiveData(mag, wind);
  const core = buildLiveSourceForecast(mag, wind, { nowMs });

  const data: LiveForecast = {
    fetchedAt: new Date(nowMs).toISOString(),
    ...core,
    onset,
  };
  cache = { at: Date.now(), data };
  return data;
}
