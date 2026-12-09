import type { CitedClaim, RedactedEvidenceBundle, VerifiedFinding } from "../types.js";

/**
 * What a rule returns when it matches. `finding.claims` always cite evidence ids that exist in
 * the bundle (tested for every rule). Confidence bands used by every rule:
 *   0.92        bad-rollout: outranks per-pod rules, whose failure it cites as supporting evidence
 *   0.85        a per-pod rule with an unambiguous signal
 *   0.6 - 0.75  the pattern matches but the cause may lie elsewhere (escalate to the LLM)
 *   0.5         the symptom matches but points at something outside the pod (e.g. a dependency)
 * The rule engine's default threshold is 0.8, so only the first two bands are final.
 */
export interface RuleResult {
  rule: string;
  finding: VerifiedFinding;
}

/** A deterministic rule: a pure function of a redacted bundle. No I/O (CLAUDE.md conventions). */
export interface Rule {
  /** Root-cause label it produces, e.g. "oom-killed". */
  name: string;
  description: string;
  evaluate: (bundle: RedactedEvidenceBundle) => RuleResult | null;
}

export const CONFIDENCE = {
  rollout: 0.92,
  clear: 0.85,
  likely: 0.75,
  partial: 0.6,
  external: 0.5,
} as const;

/** Builds a claim, de-duplicating ids and dropping undefined ones. */
export function claim(text: string, ...ids: Array<string | undefined>): CitedClaim {
  const evidenceIds = [...new Set(ids.filter((id): id is string => id !== undefined))];
  if (evidenceIds.length === 0) throw new Error(`rule bug: claim without evidence: ${text}`);
  return { text, evidenceIds };
}
