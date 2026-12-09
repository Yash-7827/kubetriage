/** Scripted Provider for agent tests: each call runs the next step of the script. */
import type { CompleteRequest, CompleteResult, LlmContentBlock, Price, Provider, Usage } from "../../src/llm/types.js";

export type Step = (req: CompleteRequest) => Partial<CompleteResult> | Promise<Partial<CompleteResult>>;

export const PRICE: Price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
export const USAGE: Usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 };

export class MockProvider implements Provider {
  readonly name = "mock" as const;
  readonly model = "mock-model";
  readonly price = PRICE;
  /** Each request as sent (messages deep-copied at call time). */
  readonly requests: CompleteRequest[] = [];

  constructor(private readonly script: Step[]) {}

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    this.requests.push({ ...req, messages: structuredClone(req.messages) });
    const step = this.script[this.requests.length - 1];
    if (!step) throw new Error(`mock script has no step ${this.requests.length}`);
    const r = await step(req);
    const usage = r.usage ?? USAGE;
    return {
      content: r.content ?? [],
      stopReason: r.stopReason ?? (r.content?.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"),
      usage,
      costUsd: r.costUsd ?? (usage.inputTokens * PRICE.input + usage.outputTokens * PRICE.output) / 1e6,
      model: r.model ?? this.model,
    };
  }
}

let seq = 0;
export function toolUse(name: string, input: unknown): LlmContentBlock {
  const block: LlmContentBlock = { type: "tool_use", id: `toolu_${++seq}`, name, input };
  return block;
}

export function text(t: string): LlmContentBlock {
  const block: LlmContentBlock = { type: "text", text: t, citations: null };
  return block;
}

/** A step that calls tools. */
export const calls = (...blocks: LlmContentBlock[]): Step => () => ({ content: blocks });

export function finding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rootCause: "config-error-causes-probe-failure",
    summary: "nginx listens on 8081 per ConfigMap gateway-nginx, but both probes check port 80.",
    confidence: 0.9,
    claims: [
      { text: "ConfigMap gateway-nginx sets listen 8081.", evidenceIds: ["ev:configmap:gateway-nginx"] },
      { text: "Readiness and liveness probes target port 80 and fail.", evidenceIds: ["ev:event:1", "ev:event:2"] },
    ],
    suggestedFix: "Set listen 80 in ConfigMap gateway-nginx, or point the probes at 8081.",
    alternatives: [],
    ...over,
  };
}
