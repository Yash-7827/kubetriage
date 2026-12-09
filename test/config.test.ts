import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("config", () => {
  it("has bounded defaults", () => {
    const c = loadConfig({});
    expect(c.llm).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5-5", effort: "medium" });
    expect(c.agent).toEqual({ maxSteps: 6, tokenBudget: 60_000, maxCostUsd: 0.05, timeoutMs: 25_000, callTimeoutMs: 20_000, maxTokensPerCall: 4096 });
  });

  it("selects Bedrock with its model id", () => {
    expect(loadConfig({ KUBETRIAGE_LLM_PROVIDER: "bedrock", AWS_REGION: "eu-central-1" }).llm).toMatchObject({
      provider: "bedrock",
      model: "anthropic.claude-sonnet-5-5",
      region: "eu-central-1",
    });
  });

  it("reads the budget and a price override", () => {
    const c = loadConfig({ KUBETRIAGE_AGENT_TOKEN_BUDGET: "20000", KUBETRIAGE_AGENT_MAX_COST_USD: "0.02", KUBETRIAGE_LLM_PRICE: "3,15" });
    expect(c.agent).toMatchObject({ tokenBudget: 20_000, maxCostUsd: 0.02 });
    expect(c.llm.price).toMatchObject({ input: 3, output: 15, cacheWrite: 3.75 });
    expect(c.llm.price?.cacheRead).toBeCloseTo(0.3);
  });

  it.each([
    { KUBETRIAGE_AGENT_MAX_STEPS: "7" },
    { KUBETRIAGE_AGENT_TOKEN_BUDGET: "-1" },
    { KUBETRIAGE_LLM_PROVIDER: "openai" },
    { KUBETRIAGE_LLM_PRICE: "cheap" },
  ])("rejects %o", (env) => {
    expect(() => loadConfig(env)).toThrow();
  });
});
