import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { failureReached, meetsTargets, percentile, renderResults, score, summarize, type Row } from "../eval/lib.js";
import { CannedAnswerSchema, evidenceIn, loadCannedAnswer, mockProvider, resolveCites } from "../eval/mock-provider.js";
import { listScenarios, type Expected } from "../eval/scenarios.js";
import type { AgentConfig } from "../src/config.js";
import { initialPrompt } from "../src/agent/prompt.js";
import { runRules } from "../src/rules/index.js";
import { triage } from "../src/triage.js";
import type { Report } from "../src/types.js";
import { CASES } from "./fixtures/cases.js";
import { fixture } from "./rules/load.js";

const AGENT: AgentConfig = { maxSteps: 6, tokenBudget: 60_000, maxCostUsd: 0.05, timeoutMs: 5_000, callTimeoutMs: 4_000, maxTokensPerCall: 4096 };
const logger = pino({ level: "silent" });

describe("failureReached", () => {
  it("waits for restarts, waiting reasons, events, phases and revisions", () => {
    expect(failureReached(fixture("oom-killed"), { restarts: 1 }).ok).toBe(true);
    const notYet = failureReached(fixture("oom-killed"), { restarts: 999 });
    expect(notYet.ok).toBe(false);
    expect(notYet.why).toContain("restarts");
    expect(failureReached(fixture("image-pull-backoff"), { waitingReason: ["ImagePullBackOff", "ErrImagePull"] }).ok).toBe(true);
    expect(failureReached(fixture("image-pull-backoff.pulling"), { waitingReason: ["ImagePullBackOff", "ErrImagePull"] }).ok).toBe(false);
    expect(failureReached(fixture("unschedulable"), { podPhase: "Pending", event: { reason: "FailedScheduling" } }).ok).toBe(true);
    expect(failureReached(fixture("unschedulable"), { podPhase: "Running" }).ok).toBe(false);
    expect(failureReached(fixture("bad-rollout"), { revisions: 2 }).ok).toBe(true);
    expect(failureReached(fixture("bad-rollout.single-revision"), { revisions: 2 }).ok).toBe(false);
  });

  it("is reached on every rule fixture for its scenario's wait condition", () => {
    const byRoot = new Map(listScenarios().map((s) => [s.expected.rootCause, s.expected.waitFor]));
    for (const name of ["oom-killed", "image-pull-backoff", "missing-secret", "missing-configmap-key", "readiness-failing", "liveness-restart", "unschedulable", "bad-rollout"]) {
      expect(failureReached(fixture(name), byRoot.get(name)!), name).toMatchObject({ ok: true });
    }
  });
});

describe("percentile", () => {
  it("uses nearest rank", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeNaN();
  });
});

function report(over: Partial<Report> = {}): Report {
  return {
    schemaVersion: 1,
    traceId: "t",
    target: { kind: "deployment", namespace: "kt-01-oom-killed", name: "report-worker" },
    generatedAt: "2026-12-11T00:00:00Z",
    path: "rules",
    threshold: 0.8,
    finding: { rootCause: "oom-killed", summary: "s", confidence: 0.85, claims: [{ text: "c", evidenceIds: ["ev:pod:x"] }] },
    alternatives: [],
    droppedClaims: [],
    downgraded: [],
    flags: [],
    missingPermissions: [],
    evidence: [],
    llm: null,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    durationMs: 120,
    ...over,
  };
}

const EXP: Expected = { rootCause: "oom-killed", expectedPath: "rules", target: "deployment/report-worker", waitFor: { restarts: 2 } };

describe("scoring", () => {
  it("scores root cause, path and uncited claims", () => {
    const r = score("01-oom-killed", EXP, report({ droppedClaims: [{ kind: "claim", rootCause: "x", text: "t", reason: "r" }, { kind: "citation", rootCause: "x", text: "t", reason: "r" }] }), true);
    expect(r).toMatchObject({ correct: true, pathMatches: true, uncitedClaims: 1, got: "oom-killed", durationMs: 120 });
    expect(score("01", EXP, report({ finding: null }), false)).toMatchObject({ correct: false, got: null, ready: false });
    expect(score("01", { ...EXP, expectedPath: "llm" }, report(), true).pathMatches).toBe(false);
  });

  it("summarizes latency by path and checks the SOW targets", () => {
    const rows: Row[] = Array.from({ length: 12 }, (_, i) =>
      score(`${i}`, EXP, report({ durationMs: (i + 1) * 100, path: i >= 10 ? "llm" : "rules", usage: { inputTokens: 10, outputTokens: 5, costUsd: i >= 10 ? 0.01 : 0 } }), true),
    );
    const s = summarize(rows);
    expect(s).toMatchObject({ total: 12, correct: 12, uncitedClaims: 0 });
    expect(s.totalCostUsd).toBeCloseTo(0.02);
    expect(s.latency.rules).toEqual({ n: 10, p50: 500, p95: 1000 });
    expect(s.latency.llm).toEqual({ n: 2, p50: 1100, p95: 1200 });
    expect(meetsTargets(s)).toBe(true);
    expect(meetsTargets({ ...s, correct: 9 })).toBe(false);
    expect(meetsTargets({ ...s, uncitedClaims: 1 })).toBe(false);
  });

  it("renders results.md with the metrics and one row per scenario", () => {
    const rows = [score("01-oom-killed", EXP, report(), true), score("02-image-pull-backoff", { ...EXP, rootCause: "image-pull-backoff" }, report(), false)];
    const md = renderResults(rows, { context: "kind-kubetriage", llm: "mock", generatedAt: "2026-12-11T00:00:00Z", gitSha: "abcdef1234" });
    expect(md).toContain("Generated 2026-12-11T00:00:00Z on `kind-kubetriage` at `abcdef1`. LLM: mock.");
    expect(md).toContain("| Accuracy (correct root cause) | 1 / 2 | ≥ 2 / 2 |");
    expect(md).toContain("| Uncited claims dropped by the verifier | 0 | 0 |");
    expect(md).toContain("| Latency p50 / p95, rules path (n=2) | 120 ms / 120 ms | p95 < 3 s |");
    expect(md).toContain("| Latency p50 / p95, LLM path (n=0) | – / – | p95 < 30 s |");
    expect(md).toContain("**FAIL**");
    expect(md).toContain("| 02-image-pull-backoff ⚠ | `image-pull-backoff` | `oom-killed` | **no** |");
    expect(md).toContain("failure state not reached");
  });
});

describe("mock provider (CI stand-in for the LLM)", () => {
  it("has a valid canned answer for every LLM scenario and none for the rules ones", () => {
    for (const s of listScenarios()) {
      const answer = loadCannedAnswer(s.dir);
      if (s.expected.expectedPath === "llm") {
        expect(answer, s.id).not.toBeNull();
        expect(answer!.rootCause, s.id).toBe(s.expected.rootCause);
        expect(() => CannedAnswerSchema.parse(answer)).not.toThrow();
      } else expect(answer, s.id).toBeNull();
    }
  });

  it("reads evidence from the agent's first prompt", () => {
    const bundle = fixture("probe-config-mixed");
    const items = evidenceIn({ system: "", messages: [{ role: "user", content: initialPrompt(bundle, runRules(bundle)) }], tools: [], maxTokens: 1, timeoutMs: 1 });
    expect(items.map((i) => i.id)).toEqual(bundle.items.map((i) => i.id));
    expect(resolveCites([{ kind: "configmap", contains: "LISTEN 8081" }], items)).toEqual(["ev:configmap:gateway-nginx"]);
    expect(resolveCites([{ kind: "configmap", contains: "nothing like this" }], items)).toEqual([]);
  });

  it.each([
    ["12-probe-config-mixed", "probe-config-mixed"],
    ["11-dependency-dns", "crashloop-exit.dependency"],
  ])("answers scenario %s on the llm path with every claim cited", async (scenario, file) => {
    const s = listScenarios().find((x) => x.id === scenario)!;
    const c = CASES.find((x) => x.file === file)!;
    const cluster = c.cluster();
    const r = await triage(c.target, { reader: cluster, logs: cluster, agent: AGENT, provider: () => mockProvider(loadCannedAnswer(s.dir)!) }, { logger });
    expect(r.path).toBe("llm");
    expect(r.finding?.rootCause).toBe(s.expected.rootCause);
    expect(r.droppedClaims.filter((d) => d.kind === "claim")).toEqual([]);
    expect(r.usage.costUsd).toBe(0);
  });
});
