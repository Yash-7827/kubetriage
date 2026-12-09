// `make agent-eval` (default scenarios 11 and 12): runs the real pipeline on deployed scenarios:
// collect -> redact -> rules -> LLM agent when the rules are ambiguous. Prints each outcome and
// writes eval/agent-results.json. Calls the configured LLM provider: this costs money (capped by
// KUBETRIAGE_AGENT_MAX_COST_USD per scenario). Uses $KUBE_CONTEXT only (the Makefile pins it).
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runAgent, type AgentOutcome } from "../src/agent/index.js";
import { collect } from "../src/collector/index.js";
import { createClusterReader } from "../src/collector/kube.js";
import { loadKubeConfig } from "../src/collector/kubeconfig.js";
import { loadConfig } from "../src/config.js";
import { createProvider } from "../src/llm/index.js";
import { childLogger } from "../src/logger.js";
import { redactBundle } from "../src/redact/index.js";
import { runRules } from "../src/rules/index.js";
import { parseTarget } from "../src/target.js";
import { listScenarios } from "./scenarios.js";

const ALLOWED_CONTEXTS = ["docker-desktop", "kind-kubetriage"];
const OUT = fileURLToPath(new URL("./agent-results.json", import.meta.url));

const context = process.env.KUBE_CONTEXT;
if (!context || !ALLOWED_CONTEXTS.includes(context)) {
  console.error(`refusing: KUBE_CONTEXT must be one of ${ALLOWED_CONTEXTS.join(", ")} (got "${context ?? ""}")`);
  process.exit(1);
}

const args = process.argv.slice(2);
const force = args.includes("--force-agent"); // run the agent even when the rules are confident
const only = args.filter((a) => !a.startsWith("--"));
const wanted = only.length > 0 ? only : ["11", "12"];

const cfg = loadConfig();
const provider = createProvider(cfg.llm);
const deps = createClusterReader(loadKubeConfig({ context }).kc);
const results: unknown[] = [];

for (const s of listScenarios().filter((x) => wanted.some((w) => x.id.startsWith(w)))) {
  const target = parseTarget(`${s.namespace}/${s.expected.target}`);
  const log = childLogger().child({ scenario: s.id });
  const started = Date.now();
  const bundle = redactBundle(await collect(target, deps));
  const rules = runRules(bundle);
  let agent: AgentOutcome | null = null;
  if (rules.status === "ambiguous" || force) agent = await runAgent({ bundle, hints: rules }, { provider, ...deps, logger: log }, cfg.agent);

  const answer = agent?.status === "ok" ? agent.finding : rules.status === "confident" ? rules.best.finding : null;
  const path = agent?.status === "ok" ? "llm" : agent ? "fallback" : "rules";
  const row = {
    scenario: s.id,
    expected: s.expected.rootCause,
    got: answer?.rootCause ?? null,
    correct: answer?.rootCause === s.expected.rootCause,
    path,
    expectedPath: s.expected.expectedPath,
    confidence: answer?.confidence ?? null,
    rules: { status: rules.status, ...(rules.status === "ambiguous" ? { reason: rules.reason } : {}), best: rules.best && { rule: rules.best.rule, confidence: rules.best.finding.confidence } },
    agent: agent && {
      status: agent.status,
      ...(agent.status === "fallback" ? { reason: agent.reason, message: agent.message } : { finding: agent.finding, alternatives: agent.alternatives, droppedClaims: agent.droppedClaims }),
      steps: agent.steps,
      evidenceFetched: agent.evidence.map((e) => e.id),
      usage: agent.usage,
      durationMs: agent.durationMs,
    },
    totalMs: Date.now() - started,
    model: provider.model,
  };
  results.push(row);
  console.log(JSON.stringify(row, null, 2));
}

writeFileSync(OUT, JSON.stringify(results, null, 2) + "\n");
console.error(`\nwrote ${OUT}`);
