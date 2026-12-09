// Builds test/fixtures/<file>.json from cases.ts with the real collector + redactor.
// Run: `npm run fixtures:rules`. test/rules/fixtures.test.ts fails if a committed fixture drifts.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { collect } from "../../src/collector/index.js";
import { redactBundle } from "../../src/redact/index.js";
import type { RedactedEvidenceBundle } from "../../src/types.js";
import { CASES, COLLECTED_AT, type FixtureCase } from "./cases.js";

export const FIXTURE_DIR = fileURLToPath(new URL("./", import.meta.url));

export async function buildFixture(c: FixtureCase): Promise<RedactedEvidenceBundle> {
  const cluster = c.cluster();
  return redactBundle(await collect(c.target, { reader: cluster, logs: cluster }, { now: () => COLLECTED_AT }));
}

export function serialise(bundle: RedactedEvidenceBundle): string {
  return JSON.stringify(bundle, null, 2) + "\n";
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  for (const c of CASES) {
    writeFileSync(`${FIXTURE_DIR}${c.file}.json`, serialise(await buildFixture(c)));
    console.log(`wrote test/fixtures/${c.file}.json`);
  }
}
