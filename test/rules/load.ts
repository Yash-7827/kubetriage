import { readFileSync } from "node:fs";
import { loadRedactedBundle } from "../../src/redact/index.js";
import type { Rule, RuleResult } from "../../src/rules/types.js";
import type { RedactedEvidenceBundle } from "../../src/types.js";

export function fixture(name: string): RedactedEvidenceBundle {
  return loadRedactedBundle(JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8")));
}

export function run(rule: Rule, name: string): RuleResult | null {
  return rule.evaluate(fixture(name));
}

/** Every evidence id cited by a result. */
export function cited(r: RuleResult | null): string[] {
  return r ? r.finding.claims.flatMap((c) => c.evidenceIds) : [];
}
