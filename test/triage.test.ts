import { pino } from "pino";
import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/config.js";
import { LlmError, type Provider } from "../src/llm/types.js";
import { renderMarkdown } from "../src/report/index.js";
import { triage, type TriageDeps, type TriageOptions } from "../src/triage.js";
import { ReportSchema } from "../src/types.js";
import { CASES } from "./fixtures/cases.js";
import { calls, finding, MockProvider, toolUse, type Step } from "./helpers/mock-provider.js";

const AGENT: AgentConfig = { maxSteps: 6, tokenBudget: 60_000, maxCostUsd: 0.05, timeoutMs: 5_000, callTimeoutMs: 4_000, maxTokensPerCall: 4096 };
const logger = pino({ level: "silent" });

function setup(file: string, script: Step[] = [], provider?: () => Provider) {
  const c = CASES.find((x) => x.file === file);
  if (!c) throw new Error(`no fixture case ${file}`);
  const cluster = c.cluster();
  const mock = new MockProvider(script);
  let created = 0;
  const deps: TriageDeps = {
    reader: cluster,
    logs: cluster,
    agent: AGENT,
    provider: () => {
      created++;
      return provider ? provider() : mock;
    },
  };
  const run = (opts: TriageOptions = {}) => triage(c.target, deps, { logger, traceId: "trace-1", ...opts });
  return { cluster, mock, run, target: c.target, created: () => created };
}

describe("triage: rules path", () => {
  it("answers a clear case from the rules, without creating a provider or spending anything", async () => {
    const s = setup("oom-killed");
    const r = await s.run();
    expect(ReportSchema.parse(r)).toEqual(r);
    expect(r.path).toBe("rules");
    expect(r.finding?.rootCause).toBe("oom-killed");
    expect(r.flags).toEqual([]);
    expect(r.llm).toBeNull();
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(s.created()).toBe(0);
    expect(r.traceId).toBe("trace-1");
    expect(r.threshold).toBe(0.8);
  });

  it("includes exactly the cited evidence, from the redacted bundle", async () => {
    const r = await setup("oom-killed").run();
    const cited = new Set([r.finding!, ...r.alternatives].flatMap((f) => f.claims.flatMap((c) => c.evidenceIds)));
    expect(new Set(r.evidence.map((e) => e.id))).toEqual(cited);
  });

  it("names missing RBAC permissions", async () => {
    const s = setup("oom-killed");
    s.cluster.failures.set("listEvents", 403);
    const r = await s.run();
    expect(r.missingPermissions).toContainEqual(expect.objectContaining({ verb: "list", resource: "events" }));
  });

  it("with the LLM off, an ambiguous case gets the rules-only report", async () => {
    const s = setup("probe-config-mixed");
    const r = await s.run({ llm: "off" });
    expect(r.path).toBe("rules");
    expect(r.finding?.rootCause).toBe("liveness-restart");
    expect(r.flags).toEqual(["ambiguous"]);
    expect(s.created()).toBe(0);
  });

  it("reports no root cause, flagged ambiguous, when nothing matches and the LLM is off", async () => {
    const r = await setup("image-pull-backoff.pulling").run({ llm: "off" });
    expect(r.finding).toBeNull();
    expect(r.flags).toEqual(["ambiguous"]);
    expect(renderMarkdown(r)).toContain("## Root cause: not determined");
  });
});

describe("triage: LLM path", () => {
  it("escalates an ambiguous case and reports the agent's verified finding", async () => {
    const s = setup("probe-config-mixed", [calls(toolUse("submit_finding", finding()))]);
    const r = await s.run();
    expect(r.path).toBe("llm");
    expect(r.finding?.rootCause).toBe("config-error-causes-probe-failure");
    expect(r.flags).toEqual([]);
    expect(r.llm).toMatchObject({ provider: "mock", model: "mock-model", outcome: "ok", calls: 1, steps: 1 });
    expect(r.usage.inputTokens).toBe(1000);
    expect(r.usage.outputTokens).toBe(200);
    expect(r.usage.costUsd).toBeGreaterThan(0);
    expect(r.evidence.map((e) => e.id)).toContain("ev:configmap:gateway-nginx");
  });

  it("records claims the verifier dropped and the confidence it lowered", async () => {
    const claims = [...(finding().claims as object[]), { text: "The image has a memory leak.", evidenceIds: [] }];
    const r = await setup("probe-config-mixed", [calls(toolUse("submit_finding", finding({ claims })))]).run();
    expect(r.path).toBe("llm");
    expect(r.droppedClaims).toEqual([{ kind: "claim", rootCause: "config-error-causes-probe-failure", text: "The image has a memory leak.", reason: "no evidence cited" }]);
    expect(r.downgraded).toEqual([expect.objectContaining({ from: 0.9, to: 0.6 })]);
    // Downgraded below the threshold: the report says so.
    expect(r.flags).toEqual(["ambiguous"]);
    expect(renderMarkdown(r)).toContain("## Removed by the verifier");
  });
});

describe("triage: fallbacks (SOW §8)", () => {
  it("simulated LLM outage: returns the rules-only report flagged llm_unavailable, never calling the real provider", async () => {
    const s = setup("probe-config-mixed");
    const r = await s.run({ simulateLlmOutage: true });
    expect(ReportSchema.parse(r)).toEqual(r);
    expect(r.path).toBe("fallback");
    expect(r.flags).toEqual(["ambiguous", "llm_unavailable"]);
    // The rules' best guess and runners-up, all cited.
    expect(r.finding?.rootCause).toBe("liveness-restart");
    expect(r.finding?.claims.length).toBeGreaterThan(0);
    expect(r.llm).toMatchObject({ provider: "outage", outcome: "fallback", reason: "llm_error", calls: 0 });
    expect(r.llm?.message).toContain("simulated LLM outage");
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(s.created()).toBe(0);
    expect(s.mock.requests).toHaveLength(0);
    const md = renderMarkdown(r);
    expect(md).toContain("**llm_unavailable**");
    expect(md).toContain("rules-only report");
  });

  it("does not affect a case the rules answer confidently", async () => {
    const r = await setup("oom-killed").run({ simulateLlmOutage: true });
    expect(r.path).toBe("rules");
    expect(r.flags).toEqual([]);
  });

  it("a real provider error falls back the same way", async () => {
    const s = setup("probe-config-mixed", [
      () => {
        throw new LlmError("rate_limited", "429 Too Many Requests", 429);
      },
    ]);
    const r = await s.run();
    expect(r.path).toBe("fallback");
    expect(r.flags).toContain("llm_unavailable");
    expect(r.llm?.message).toContain("rate_limited");
  });

  it("a provider that cannot be created falls back instead of crashing", async () => {
    const s = setup("probe-config-mixed", [], () => {
      throw new Error("bad provider config");
    });
    const r = await s.run();
    expect(r.path).toBe("fallback");
    expect(r.flags).toContain("llm_unavailable");
    expect(r.llm).toMatchObject({ outcome: "fallback", reason: "llm_error", message: "bad provider config" });
  });

  it("an exhausted budget falls back flagged budget_exhausted", async () => {
    const s = setup("probe-config-mixed");
    const r = await triage(s.target, { reader: s.cluster, logs: s.cluster, agent: { ...AGENT, maxCostUsd: 0.0001 }, provider: () => s.mock }, { logger });
    expect(r.path).toBe("fallback");
    expect(r.flags).toEqual(["ambiguous", "budget_exhausted"]);
    expect(r.finding?.rootCause).toBe("liveness-restart");
  });

  it("collection failures become evidence, not crashes", async () => {
    const s = setup("oom-killed");
    s.cluster.failures.set("getPod", 500);
    const r = await s.run({ llm: "off" });
    expect(ReportSchema.parse(r)).toEqual(r);
    expect(r.finding).toBeNull();
    expect(r.flags).toEqual(["ambiguous"]);
  });
});
