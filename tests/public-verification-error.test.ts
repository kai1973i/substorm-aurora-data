import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicVerificationError } from "../src/lib/public-verification-error.ts";

test("public verification errors drop raw URLs and OMNI parameter labels", () => {
  const raw =
    "HTTP 503 für https://cdaweb.gsfc.nasa.gov/hapi/data?id=OMNI_HRO_1MIN&parameters=AL_INDEX,AE_INDEX&token=abc";
  const clean = publicVerificationError(raw);
  assert.doesNotMatch(clean, /https?:\/\//i);
  assert.doesNotMatch(clean, /AL_INDEX|AE_INDEX|token|SuperMAG/i);
  assert.match(clean, /HTTP 503/);
  assert.match(clean, /\[OMNI-URL\]/);

  const labels = publicVerificationError("Parameter AL_INDEX, AE_INDEX, token und SuperMAG");
  assert.doesNotMatch(labels, /AL_INDEX|AE_INDEX|token|SuperMAG/i);
  assert.match(labels, /OMNI-Parameter/);
});

test("public verification errors keep plain messages unchanged", () => {
  assert.equal(
    publicVerificationError("HTTP 503 beim Laden der OMNI-1-min-Daten (Jahr 2026)."),
    "HTTP 503 beim Laden der OMNI-1-min-Daten (Jahr 2026).",
  );
});

test("verification scripts sanitize public errors", () => {
  for (const name of ["evaluate-onset-log.mts", "evaluate-activity-log.mts"]) {
    const source = readFileSync(new URL(`../scripts/${name}`, import.meta.url), "utf8");
    assert.match(source, /publicVerificationError\(message\)/, name);
    assert.doesNotMatch(source, /throw new Error\(`HTTP \$\{res\.status\} für \$\{url\}`\)/, name);
  }
});
