import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const SCENARIOS_DIR = fileURLToPath(new URL("./scenarios/", import.meta.url));
export const EVAL_LABEL_KEY = "app.kubernetes.io/part-of";
export const EVAL_LABEL_VALUE = "kubetriage-eval";

export const ExpectedSchema = z.strictObject({
  rootCause: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "kebab-case label"),
  expectedPath: z.enum(["rules", "llm"]),
  /** What to triage inside the scenario namespace: `deployment/<name>` (the failing workload). */
  target: z.string().regex(/^deployment\/[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "deployment/<name>"),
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
