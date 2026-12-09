/**
 * Every rule. Precedence between overlapping rules is set by confidence, not by order here:
 *   bad-rollout 0.92 > per-pod rules 0.85 > partial matches 0.5-0.75 (left to the LLM).
 * Order only breaks ties below the top result. test/rules/overlap.test.ts pins which rule wins
 * for every fixture.
 */
import { badRollout } from "./bad-rollout.js";
import { crashloopExit } from "./crashloop-exit.js";
import { imagePullBackoff } from "./image-pull-backoff.js";
import { livenessRestart } from "./liveness-restart.js";
import { missingConfigMapKey } from "./missing-configmap-key.js";
import { missingSecret } from "./missing-secret.js";
import { oomKilled } from "./oom-killed.js";
import { readinessFailing } from "./readiness-failing.js";
import type { Rule } from "./types.js";
import { unschedulable } from "./unschedulable.js";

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
