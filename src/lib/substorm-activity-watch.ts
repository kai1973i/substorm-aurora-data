/**
 * Quality and drift watch for the experimental activity tile.
 *
 * Pure rules only: no values are changed or hidden. Flags explain when inputs are close to
 * the gates, when the backup source is active, or when the archived verification drifts.
 */
import type { ActivityForecastQuality } from "./substorm-activity.ts";
import type { ActivityVerification } from "./substorm-activity-verification.ts";

export interface ActivityWatch {
  level: "ok" | "watch";
  flags: string[];
}

export const ACTIVITY_RAW_COVERAGE_WATCH = 0.6;
export const ACTIVITY_VALID_WATCH = 0.8;
export const ACTIVITY_TAIL_GAP_WATCH_MINUTES = 2;
export const ACTIVITY_VERIFY_MIN_SAMPLE = 10;

/** Live-input watch flags for a tile with status ok. */
export function buildActivityWatch(input: {
  source: string | null;
  fallbackUsed: boolean;
  imapBackupUsed?: boolean;
  aceBackupUsed?: boolean;
  quality: ActivityForecastQuality | null;
}): ActivityWatch {
  const flags: string[] = [];
  const q = input.quality;
  if (q) {
    if (Number.isFinite(q.rawCoverage120) && q.rawCoverage120 < ACTIVITY_RAW_COVERAGE_WATCH) {
      flags.push(
        `Rohabdeckung 120 min nur ${(q.rawCoverage120 * 100).toLocaleString("de-DE", { maximumFractionDigits: 1 })} % (Gate 50 %)`,
      );
    }
    if (Number.isFinite(q.imfValidFrac120) && q.imfValidFrac120 < ACTIVITY_VALID_WATCH) {
      flags.push(
        `IMF gültig ${(q.imfValidFrac120 * 100).toLocaleString("de-DE", { maximumFractionDigits: 1 })} %`,
      );
    }
    if (Number.isFinite(q.plasmaValidFrac120) && q.plasmaValidFrac120 < ACTIVITY_VALID_WATCH) {
      flags.push(
        `Plasma gültig ${(q.plasmaValidFrac120 * 100).toLocaleString("de-DE", { maximumFractionDigits: 1 })} %`,
      );
    }
    if (Number.isFinite(q.imfFilledFrac120) && q.imfFilledFrac120 > 0.15) {
      flags.push(
        `IMF-Lücken gefüllt ${(q.imfFilledFrac120 * 100).toLocaleString("de-DE", { maximumFractionDigits: 1 })} %`,
      );
    }
    if (Number.isFinite(q.plasmaFilledFrac120) && q.plasmaFilledFrac120 > 0.15) {
      flags.push(
        `Plasma-Lücken gefüllt ${(q.plasmaFilledFrac120 * 100).toLocaleString("de-DE", { maximumFractionDigits: 1 })} %`,
      );
    }
    if (
      typeof q.tailGapMinutes === "number" &&
      Number.isFinite(q.tailGapMinutes) &&
      q.tailGapMinutes >= ACTIVITY_TAIL_GAP_WATCH_MINUTES
    ) {
      flags.push(`Randlücke ${q.tailGapMinutes} min`);
    }
  }
  if (input.imapBackupUsed || input.source === "IMAP") {
    flags.push(
      "IMAP-Backup aktiv: füllt Lücken von SOLAR-1 und ist im Quellenhinweis gekennzeichnet; IMAP ist nicht mit der SOLAR-1-Historie geprüft",
    );
  }
  if (input.aceBackupUsed || input.fallbackUsed || input.source === "ACE") {
    flags.push(
      "Backup-Quelle ACE aktiv: nicht mit SOLAR-1-Historie geprüft; die Live-Prüfung nutzt ACE als Proxy",
    );
  }
  return { level: flags.length > 0 ? "watch" : "ok", flags };
}

/** Rolling archive drift flags from the delayed AL verification (when available). */
export function activityVerificationWatch(verification: ActivityVerification | null): ActivityWatch {
  if (!verification || verification.status !== "ok" || !verification.metrics) {
    return { level: "ok", flags: [] };
  }
  const flags: string[] = [];
  const series = [
    { key: "h60_tweedie15", horizon: "60", label: "H=60 Mittel" },
    { key: "h60_quantile75_full", horizon: "60", label: "H=60 oberes Quartil" },
    { key: "h30_tweedie15", horizon: "30", label: "H=30 Mittel" },
    { key: "h30_quantile75_full", horizon: "30", label: "H=30 oberes Quartil" },
  ] as const;
  for (const { key, horizon, label } of series) {
    const metrics = verification.metrics[horizon]?.[key];
    const all = metrics?.all;
    const recent = metrics?.last7d;
    if (!all || !recent || recent.n < ACTIVITY_VERIFY_MIN_SAMPLE) continue;
    if (Math.abs(recent.bias_fraction) > 0.25) {
      const bias = (recent.bias_fraction * 100).toLocaleString("de-DE", { maximumFractionDigits: 1 });
      flags.push(
        `Archiv-Bias letzte 7 Tage (${label}): ${recent.bias_fraction > 0 ? "+" : ""}${bias} %`,
      );
    }
    if (all.rmse_nt > 0 && recent.rmse_nt > all.rmse_nt * 1.25) {
      flags.push(
        `Archiv-RMSE letzte 7 Tage (${label}) ${(recent.rmse_nt * 100 / all.rmse_nt - 100).toLocaleString("de-DE", { maximumFractionDigits: 0 })} % über Gesamt`,
      );
    }
  }
  return { level: flags.length > 0 ? "watch" : "ok", flags };
}
