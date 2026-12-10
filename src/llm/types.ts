/**
 * Provider-neutral LLM interface (SOW §5 "LLM provider layer"). Every LLM call in kubetriage goes
 * through a Provider, which requires a token cap and a timeout on each call (CLAUDE.md constraint 5).
 * Both shipped providers speak the Anthropic Messages API (first-party and Bedrock), so the
 * message and tool shapes are the Anthropic SDK's own types.
 */
import type Anthropic from "@anthropic-ai/sdk";

export type LlmMessage = Anthropic.Beta.BetaMessageParam;
export type LlmTool = Anthropic.Beta.BetaTool;
export type LlmContentBlock = Anthropic.Beta.BetaContentBlock;
export type ToolUseBlock = Anthropic.Beta.BetaToolUseBlock;
export type ToolResultBlock = Anthropic.Beta.BetaToolResultBlockParam;

export interface CompleteRequest {
  system: string;
  messages: LlmMessage[];
  tools: LlmTool[];
  /** Output cap for this call (thinking included). Required: no unbounded calls. */
  maxTokens: number;
  /** Per-call timeout in ms. Required: no unbounded calls. */
  timeoutMs: number;
  /** Aborts the call (the agent's overall deadline). */
  signal?: AbortSignal;
}

export interface Usage {
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface CompleteResult {
  content: LlmContentBlock[];
  stopReason: string | null;
  usage: Usage;
  /** Estimated cost of this call in USD (see pricing.ts). */
  costUsd: number;
  /** The model that served the call (may differ from the requested one after a fallback). */
  model: string;
}

export interface Price {
  /** USD per million tokens. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Provider {
  readonly name: "anthropic" | "bedrock" | "mock" | "outage";
  readonly model: string;
  /** Price of the configured model, so callers can bound a call's cost before making it. */
  readonly price: Price;
  /** Throws LlmError on any failure. */
  complete(req: CompleteRequest): Promise<CompleteResult>;
}

export type LlmErrorKind = "timeout" | "aborted" | "rate_limited" | "auth" | "bad_request" | "unavailable" | "api";

export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** Every token the model read or wrote; what the agent's token budget counts. */
export function totalTokens(u: Usage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}
