/**
 * The rule engine (SOW §5 step 3): runs every rule over a redacted bundle and decides whether
 * the rules are confident enough to answer, or the case is ambiguous and goes to the LLM (FR-5).
 * Pure: no I/O, no clock, no logging. The caller logs path, timing and the outcome.
 */
import { VerifiedFindingSchema, type RedactedEvidenceBundle } from "../types.js";
import { RULES } from "./registry.js";
import type { Rule, RuleResult } from "./types.js";

export const DEFAULT_THRESHOLD = 0.8;

/** Report alternatives are capped at 2 (FR-8; ReportSchema.alternatives). */
export const MAX_ALTERNATIVES = 2;

export type AmbiguousReason =
  /** No rule matched. */
  | "no-match"
  /** The best result is below the threshold. */
  | "below-threshold"
  /** Two different rules share the top confidence at or above the threshold: no forced answer (SOW §8). */
  | "tie";

interface Common {
  threshold: number;
  /** Runner-up results, highest confidence first, at most MAX_ALTERNATIVES. */
  alternatives: RuleResult[];
  /** Every result, highest confidence first (ties keep registry order). */
  results: RuleResult[];
  /** Rules that threw or returned an invalid result. They are skipped, never fatal. */
  errors: Array<{ rule: string; message: string }>;
}

export type EngineOutcome =
  | (Common & { status: "confident"; best: RuleResult })
  | (Common & { status: "ambiguous"; reason: AmbiguousReason; best: RuleResult | null });

export interface EngineOptions {
  /** Minimum confidence for a final answer, in [0, 1]. Default 0.8. */
  threshold?: number;
  /** Rules to run; defaults to the registry. */
  rules?: readonly Rule[];
}

export function validateThreshold(threshold: number): number {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError(`rule threshold must be a number between 0 and 1, got ${threshold}`);
  }
  return threshold;
}

/** Validates a rule's output: right name, schema-valid finding (cited claims, confidence in [0,1]). */
function check(rule: Rule, r: RuleResult): string | undefined {
  if (r.rule !== rule.name) return `returned rule "${r.rule}"`;
  if (r.finding.rootCause !== rule.name) return `returned rootCause "${r.finding.rootCause}"`;
  const parsed = VerifiedFindingSchema.safeParse(r.finding);
  return parsed.success ? undefined : `invalid finding: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
}

export function runRules(bundle: RedactedEvidenceBundle, options: EngineOptions = {}): EngineOutcome {
  const threshold = validateThreshold(options.threshold ?? DEFAULT_THRESHOLD);
  const errors: Common["errors"] = [];
  const results: RuleResult[] = [];

  for (const rule of options.rules ?? RULES) {
    let r: RuleResult | null;
    try {
      r = rule.evaluate(bundle);
    } catch (err) {
      errors.push({ rule: rule.name, message: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (r === null) continue;
    const problem = check(rule, r);
    if (problem) errors.push({ rule: rule.name, message: problem });
    else results.push(r);
  }

  // Array.prototype.sort is stable, so equal confidences keep registry order.
  results.sort((a, b) => b.finding.confidence - a.finding.confidence);
  const [best, ...rest] = results;
  const common = { threshold, alternatives: rest.slice(0, MAX_ALTERNATIVES), results, errors };

  if (!best) return { ...common, status: "ambiguous", reason: "no-match", best: null };
  if (best.finding.confidence < threshold) return { ...common, status: "ambiguous", reason: "below-threshold", best };
  if (rest[0] && rest[0].finding.confidence === best.finding.confidence) return { ...common, status: "ambiguous", reason: "tie", best };
  return { ...common, status: "confident", best };
}
