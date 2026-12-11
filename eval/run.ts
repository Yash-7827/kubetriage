// `make eval`: for each deployed scenario, wait for its failure state, run the full triage, score
// the report against expected.json and write eval/results.md. Reports are saved to eval/out/.
//
//   npx tsx eval/run.ts [--llm real|mock|off] [--wait <seconds>] [--no-fail] [<scenario prefix>...]
//
// --llm real (default) calls the configured provider for scenarios the rules find ambiguous (costs
// money, at most KUBETRIAGE_AGENT_MAX_COST_USD each). --llm mock uses the canned answers in
// eval/scenarios/<id>/llm-mock.json (CI: no network, no cost). --llm off never calls an LLM.
// Exits 1 when the SOW targets (>= 10/12 correct, 0 uncited claims) are missed, unless --no-fail.
// Uses $KUBE_CONTEXT only (the Makefile pins it); the current kube context is never read.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { collect } from "../src/collector/index.js";
import { createClusterReader } from "../src/collector/kube.js";
import { loadKubeConfig } from "../src/collector/kubeconfig.js";
import { loadConfig } from "../src/config.js";
import { createProvider, type Provider } from "../src/llm/index.js";
import { childLogger } from "../src/logger.js";
import { redactBundle } from "../src/redact/index.js";
import { renderJson, renderMarkdown } from "../src/report/index.js";
import { parseTarget } from "../src/target.js";
import { triage } from "../src/triage.js";
import { failureReached, meetsTargets, renderResults, score, summarize, type Row } from "./lib.js";
import { loadCannedAnswer, mockProvider } from "./mock-provider.js";
import { listScenarios } from "./scenarios.js";

const ALLOWED_CONTEXTS = ["docker-desktop", "kind-kubetriage"];
const RESULTS = fileURLToPath(new URL("./results.md", import.meta.url));
const OUT_DIR = fileURLToPath(new URL("./out/", import.meta.url));
const POLL_MS = 5_000;

const context = process.env.KUBE_CONTEXT;
if (!context || !ALLOWED_CONTEXTS.includes(context)) {
  console.error(`refusing: KUBE_CONTEXT must be one of ${ALLOWED_CONTEXTS.join(", ")} (got "${context ?? ""}")`);
  process.exit(1);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    llm: { type: "string", default: process.env.EVAL_LLM || "real" },
    wait: { type: "string", default: process.env.EVAL_WAIT_S || "300" },
    "no-fail": { type: "boolean", default: false },
  },
});
const llm = values.llm;
if (llm !== "real" && llm !== "mock" && llm !== "off") {
  console.error(`--llm must be real, mock or off (got "${llm}")`);
  process.exit(2);
}
const waitMs = Number(values.wait) * 1000;
if (!(waitMs > 0)) {
  console.error(`--wait must be a positive number of seconds (got "${values.wait}")`);
  process.exit(2);
}

const cfg = loadConfig();
const deps = createClusterReader(loadKubeConfig({ context }).kc);
const scenarios = listScenarios().filter((s) => positionals.length === 0 || positionals.some((p) => s.id.startsWith(p)));
mkdirSync(OUT_DIR, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rows: Row[] = [];

for (const s of scenarios) {
  const target = parseTarget(`${s.namespace}/${s.expected.target}`);
  const log = childLogger().child({ scenario: s.id });

  // 1. Wait for the failure state, judged on the same evidence triage will see.
  const started = Date.now();
  let state: { ok: boolean; why: string };
  let lastReport = 0;
  for (;;) {
    state = failureReached(redactBundle(await collect(target, deps)), s.expected.waitFor);
    if (state.ok || Date.now() - started > waitMs) break;
    if (Date.now() - lastReport > 30_000) {
      console.error(`${s.id}: ${state.why}`);
      lastReport = Date.now();
    }
    await sleep(POLL_MS);
  }
  console.error(`${s.id}: ${state.ok ? `ready after ${Math.round((Date.now() - started) / 1000)} s` : `NOT ready after ${values.wait} s (${state.why}); triaging anyway`}`);

  // 2. Triage, with the LLM mode chosen for this run.
  let provider: () => Provider;
  if (llm === "mock") {
    const answer = loadCannedAnswer(s.dir);
    provider = () => {
      if (!answer) throw new Error(`no ${s.id}/llm-mock.json for --llm mock`);
      return mockProvider(answer, `canned-${s.id}`);
    };
  } else {
    provider = () => createProvider(cfg.llm);
  }
  const report = await triage(target, { ...deps, agent: cfg.agent, provider }, {
    logger: log,
    threshold: cfg.triage.threshold,
    collectTimeoutMs: cfg.triage.collectTimeoutMs,
    llm: llm === "off" ? "off" : "auto",
  });
  writeFileSync(join(OUT_DIR, `${s.id}.json`), renderJson(report));
  writeFileSync(join(OUT_DIR, `${s.id}.md`), renderMarkdown(report));

  // 3. Score.
  const row = score(s.id, s.expected, report, state.ok);
  if (report.llm?.outcome === "fallback") row.note = `LLM fell back: ${report.llm.reason ?? ""} ${report.llm.message ?? ""}`.trim();
  rows.push(row);
  console.log(`${row.correct ? "PASS" : "FAIL"} ${s.id.padEnd(32)} got=${row.got ?? "-"} path=${row.path} ${Math.round(row.durationMs)} ms $${row.costUsd.toFixed(4)}`);
}

let gitSha: string | undefined;
try {
  gitSha = process.env.GITHUB_SHA ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {
  gitSha = undefined;
}
const llmLabel = llm === "mock" ? "mock (canned answers, eval/scenarios/*/llm-mock.json)" : llm === "off" ? "off" : `${cfg.llm.provider} ${cfg.llm.model}`;
const md = renderResults(rows, { context, llm: llmLabel, generatedAt: new Date().toISOString(), gitSha });
writeFileSync(RESULTS, md);
console.log(`\n${md}`);
console.error(`wrote ${RESULTS} and per-scenario reports in ${OUT_DIR}`);

const summary = summarize(rows);
if (!values["no-fail"] && !meetsTargets(summary, rows.length)) process.exitCode = 1;
