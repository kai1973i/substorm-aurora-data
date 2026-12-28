/**
 * Sanitize error messages before they are stored in public verification files.
 *
 * Network errors can contain raw request URLs with OMNI parameter names or token-like
 * text. The public JSON must stay free of raw URLs and such labels; logs stay separate.
 */
export function publicVerificationError(message: string): string {
  return message
    .replace(/https?:\/\/\S+/gi, "[OMNI-URL]")
    .replace(/\b(?:AL_INDEX|AE_INDEX)\b/gi, "OMNI-Parameter")
    .replace(/\bSuperMAG\b/gi, "Archivquelle")
    .replace(/\btoken\b/gi, "Zugangsschlüssel");
}
