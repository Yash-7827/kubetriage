import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const SCENARIOS_DIR = fileURLToPath(new URL("./scenarios/", import.meta.url));
export const EVAL_LABEL_KEY = "app.kubernetes.io/part-of";
export const EVAL_LABEL_VALUE = "kubetriage-eval";

/**
 * The failure state to wait for before triage (eval/run.ts), checked on the evidence bundle.
 * Every condition given must hold.
 */
export const WaitForSchema = z.strictObject({
  /** Some container restarted at least this many times. */
  restarts: z.number().int().positive().optional(),
  /** Some container is waiting with one of these reasons. */
  waitingReason: z.array(z.string().min(1)).min(1).optional(),
  /** Events with this reason, counted with their repeat counts. */
  event: z.strictObject({ reason: z.string().min(1), count: z.number().int().positive().optional() }).optional(),
  /** Some pod is in this phase. */
  podPhase: z.enum(["Pending", "Running", "Succeeded", "Failed", "Unknown"]).optional(),
  /** At least this many Deployment revisions (ReplicaSets with a revision). */
  revisions: z.number().int().positive().optional(),
});
export type WaitFor = z.infer<typeof WaitForSchema>;

export const ExpectedSchema = z.strictObject({
  rootCause: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "kebab-case label"),
  expectedPath: z.enum(["rules", "llm"]),
  /** What to triage inside the scenario namespace: `deployment/<name>` (the failing workload). */
  target: z.string().regex(/^deployment\/[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "deployment/<name>"),
  waitFor: WaitForSchema,
});
export type Expected = z.infer<typeof ExpectedSchema>;

export interface Scenario {
  /** Directory name, e.g. "01-oom-killed". */
  id: string;
  /** Namespace the scenario runs in: "kt-<id>". */
  namespace: string;
  dir: string;
  expected: Expected;
}

export function listScenarios(dir: string = SCENARIOS_DIR): Scenario[] {
  return readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isDirectory())
    .sort()
    .map((id) => ({
      id,
      namespace: `kt-${id}`,
      dir: join(dir, id),
      expected: ExpectedSchema.parse(JSON.parse(readFileSync(join(dir, id, "expected.json"), "utf8"))),
    }));
}
