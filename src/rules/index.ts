/**
 * The rule registry. Rules are pure functions of a redacted bundle (CLAUDE.md conventions); the
 * engine (a later step) runs them all and keeps findings above its threshold (default 0.8).
 * Precedence between overlapping rules is set by confidence, not by order here:
 *   bad-rollout 0.92 > per-pod rules 0.85 > partial matches 0.5-0.75 (left to the LLM).
 * test/rules/overlap.test.ts pins which rule wins for every fixture.
 */
import { badRollout } from "./bad-rollout.js";
import { crashloopExit } from "./crashloop-exit.js";
import { imagePullBackoff } from "./image-pull-backoff.js";
import { livenessRestart } from "./liveness-restart.js";
import { missingConfigMapKey } from "./missing-configmap-key.js";
import { missingSecret } from "./missing-secret.js";
import { oomKilled } from "./oom-killed.js";
import { readinessFailing } from "./readiness-failing.js";
import type { Rule, RuleResult } from "./types.js";
import { unschedulable } from "./unschedulable.js";
import type { RedactedEvidenceBundle } from "../types.js";

export const RULES: readonly Rule[] = [
  badRollout,
  oomKilled,
  imagePullBackoff,
  missingSecret,
  missingConfigMapKey,
  unschedulable,
  livenessRestart,
  readinessFailing,
  crashloopExit,
];

/** Every rule's result, highest confidence first. */
export function evaluateRules(bundle: RedactedEvidenceBundle): RuleResult[] {
  return RULES.map((r) => r.evaluate(bundle))
    .filter((r): r is RuleResult => r !== null)
    .sort((a, b) => b.finding.confidence - a.finding.confidence);
}

export { CONFIDENCE, type Rule, type RuleResult } from "./types.js";
