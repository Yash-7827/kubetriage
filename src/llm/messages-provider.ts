/**
 * Shared Provider implementation over the Anthropic Messages API. The first-party client and the
 * Bedrock (Mantle) client expose the same `beta.messages.create`, so only construction differs.
 */
import Anthropic from "@anthropic-ai/sdk";
import { costUsd, priceFor } from "./pricing.js";
import { LlmError, type CompleteRequest, type CompleteResult, type Price, type Provider, type Usage } from "./types.js";

export type Effort = "low" | "medium" | "high";

/** The slice of an Anthropic-compatible client this provider uses. */
export interface MessagesClient {
  beta: { messages: Pick<Anthropic["beta"]["messages"], "create"> };
}

export interface MessagesProviderOptions {
  name: "anthropic" | "bedrock";
  client: MessagesClient;
  model: string;
  effort: Effort;
  /** Overrides the built-in price table (required for models it does not list). */
  price?: Price | undefined;
  /** Server-side refusal fallback (first-party API only; Bedrock does not support it). */
  refusalFallback: boolean;
  /** SDK retries per call (429/5xx). Bounded by the call timeout and the caller's signal. */
  maxRetries?: number;
}

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export class MessagesProvider implements Provider {
  readonly name: "anthropic" | "bedrock";
  readonly model: string;
  readonly price: Price;

  constructor(private readonly opts: MessagesProviderOptions) {
    const price = opts.price ?? priceFor(opts.model);
    if (!price) throw new Error(`no price known for model "${opts.model}"; set KUBETRIAGE_LLM_PRICE="<input>,<output>" (USD per million tokens)`);
    this.name = opts.name;
    this.model = opts.model;
    this.price = price;
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    if (!(req.maxTokens > 0) || !(req.timeoutMs > 0)) throw new LlmError("bad_request", "maxTokens and timeoutMs must be positive");
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await this.opts.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: req.maxTokens,
          // The system prompt and tool list are stable across the agent's turns; automatic
          // caching (top-level cache_control) keeps the growing conversation prefix cached.
          cache_control: { type: "ephemeral" },
          system: req.system,
          tools: req.tools,
          messages: req.messages,
          output_config: { effort: this.opts.effort },
          ...(this.opts.refusalFallback ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
        },
        { timeout: req.timeoutMs, maxRetries: this.opts.maxRetries ?? 1, ...(req.signal ? { signal: req.signal } : {}) },
      );
    } catch (err) {
      throw toLlmError(err);
    }
    const usage: Usage = {
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
      cacheReadTokens: res.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: res.usage.cache_creation_input_tokens ?? 0,
    };
    // After a refusal fallback another model may have served the call: price it at its own rate.
    const price = res.model === this.model ? this.price : (priceFor(res.model) ?? this.price);
    return { content: res.content, stopReason: res.stop_reason, usage, costUsd: costUsd(usage, price), model: res.model };
  }
}

/** Typed SDK errors -> LlmError, most specific first. */
export function toLlmError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  if (err instanceof Anthropic.CredentialsError) return new LlmError("auth", `no credentials: ${err.message}`);
  if (err instanceof Anthropic.APIUserAbortError) return new LlmError("aborted", "LLM call aborted");
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new LlmError("timeout", "LLM call timed out");
  if (err instanceof Anthropic.APIConnectionError) return new LlmError("unavailable", `LLM connection error: ${err.message}`);
  if (err instanceof Anthropic.RateLimitError) return new LlmError("rate_limited", err.message, err.status);
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new LlmError("auth", err.message, err.status);
  }
  if (err instanceof Anthropic.BadRequestError) return new LlmError("bad_request", err.message, err.status);
  if (err instanceof Anthropic.InternalServerError) return new LlmError("unavailable", err.message, err.status);
  if (err instanceof Anthropic.APIError) return new LlmError("api", err.message, typeof err.status === "number" ? err.status : undefined);
  if (err instanceof Anthropic.AnthropicError) return new LlmError("api", err.message);
  return new LlmError("api", err instanceof Error ? err.message : String(err));
}
