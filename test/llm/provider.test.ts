import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { anthropicProvider } from "../../src/llm/anthropic.js";
import { bedrockProvider } from "../../src/llm/bedrock.js";
import { MessagesProvider, toLlmError, type MessagesClient } from "../../src/llm/messages-provider.js";
import { baseModelId, costUsd, priceFor } from "../../src/llm/pricing.js";
import { LlmError, totalTokens, type CompleteRequest } from "../../src/llm/types.js";

type Body = Record<string, unknown>;

/** A fake Messages client that records what it was sent and answers with `reply`. */
function fakeClient(reply: Partial<Anthropic.Beta.BetaMessage> | Error) {
  const sent: Array<{ body: Body; opts: Record<string, unknown> }> = [];
  const client = {
    beta: {
      messages: {
        create: (body: Body, opts: Record<string, unknown>) => {
          sent.push({ body, opts });
          if (reply instanceof Error) return Promise.reject(reply);
          return Promise.resolve({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "hi", citations: null }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100 },
            ...reply,
          });
        },
      },
    },
  } as unknown as MessagesClient;
  return { client, sent };
}

const REQ: CompleteRequest = {
  system: "sys",
  messages: [{ role: "user", content: "hello" }],
  tools: [{ name: "t", description: "d", input_schema: { type: "object", properties: {} } }],
  maxTokens: 2048,
  timeoutMs: 5000,
};

const provider = (client: MessagesClient, name: "anthropic" | "bedrock" = "anthropic", model = "claude-opus-5-5") =>
  new MessagesProvider({ name, client, model, effort: "medium", refusalFallback: name === "anthropic" });

describe("MessagesProvider", () => {
  it("sends a bounded, cached request with effort and the refusal fallback", async () => {
    const { client, sent } = fakeClient({});
    const ac = new AbortController();
    await provider(client).complete({ ...REQ, signal: ac.signal });
    const { body, opts } = sent[0]!;
    expect(body).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 2048,
      system: "sys",
      cache_control: { type: "ephemeral" },
      output_config: { effort: "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    expect(body.messages).toEqual(REQ.messages);
    expect(body.tools).toEqual(REQ.tools);
    expect(body).not.toHaveProperty("thinking"); // adaptive by default; disabling is a 400 on Opus 5.5
    expect(opts).toMatchObject({ timeout: 5000, maxRetries: 1, signal: ac.signal });
  });

  it("does not send the refusal fallback to Bedrock", async () => {
    const { client, sent } = fakeClient({ model: "anthropic.claude-opus-5-5" });
    await provider(client, "bedrock", "anthropic.claude-opus-5-5").complete(REQ);
    expect(sent[0]!.body).not.toHaveProperty("fallbacks");
    expect(sent[0]!.body).not.toHaveProperty("betas");
  });

  it("reports usage and cost", async () => {
    const { client } = fakeClient({});
    const r = await provider(client).complete(REQ);
    expect(r.usage).toEqual({ inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 100 });
    expect(totalTokens(r.usage)).toBe(3600);
    // 1000*$4 + 500*$20 + 2000*$0.20 + 100*$5, per million
    expect(r.costUsd).toBeCloseTo((4000 + 10000 + 400 + 500) / 1e6, 10);
    expect(r).toMatchObject({ stopReason: "end_turn", model: "claude-opus-5-5" });
  });

  it("prices a call served by a fallback model at that model's rate", async () => {
    const { client } = fakeClient({ model: "claude-opus-4-8", usage: { input_tokens: 1_000_000, output_tokens: 0 } as never });
    expect((await provider(client).complete(REQ)).costUsd).toBeCloseTo(5);
  });

  it.each([
    [{ maxTokens: 0 }, "maxTokens"],
    [{ timeoutMs: 0 }, "timeoutMs"],
  ])("refuses unbounded calls (%o)", async (over, field) => {
    const { client, sent } = fakeClient({});
    await expect(provider(client).complete({ ...REQ, ...over })).rejects.toThrow(field);
    await expect(provider(client).complete({ ...REQ, ...over })).rejects.toBeInstanceOf(LlmError);
    expect(sent).toHaveLength(0);
  });

  it("maps SDK errors to typed LlmErrors", async () => {
    const { client } = fakeClient(new Anthropic.RateLimitError(429, undefined, "slow down", new Headers()));
    await expect(provider(client).complete(REQ)).rejects.toMatchObject({ kind: "rate_limited", status: 429 });
  });

  it("needs a price for the model", () => {
    const { client } = fakeClient({});
    expect(() => provider(client, "anthropic", "claude-unknown-9")).toThrow(/KUBETRIAGE_LLM_PRICE/);
    const p = new MessagesProvider({ name: "anthropic", client, model: "claude-unknown-9", effort: "low", refusalFallback: false, price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 } });
    expect(p.price.output).toBe(2);
  });
});

describe("toLlmError", () => {
  const h = new Headers();
  it.each([
    [new Anthropic.CredentialsError("Could not resolve authentication method"), "auth"],
    [new Anthropic.APIUserAbortError(), "aborted"],
    [new Anthropic.APIConnectionTimeoutError(), "timeout"],
    [new Anthropic.APIConnectionError({ message: "ECONNRESET" }), "unavailable"],
    [new Anthropic.AuthenticationError(401, undefined, "bad key", h), "auth"],
    [new Anthropic.PermissionDeniedError(403, undefined, "nope", h), "auth"],
    [new Anthropic.BadRequestError(400, undefined, "bad", h), "bad_request"],
    [new Anthropic.InternalServerError(529, undefined, "overloaded", h), "unavailable"],
    [new Anthropic.NotFoundError(404, undefined, "no model", h), "api"],
    [new Error("boom"), "api"],
  ])("%s -> %s", (err, kind) => {
    expect(toLlmError(err).kind).toBe(kind);
  });
});

describe("pricing", () => {
  it("strips Bedrock prefixes", () => {
    expect(baseModelId("anthropic.claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(baseModelId("global.anthropic.claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(priceFor("us.anthropic.claude-haiku-5-5")?.input).toBe(0.1);
  });

  it("computes cost per million tokens", () => {
    expect(costUsd({ inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 0, cacheWriteTokens: 0 }, priceFor("claude-opus-5-5")!)).toBe(24);
  });
});

describe("provider factories", () => {
  it("builds the first-party provider", () => {
    const p = anthropicProvider({ model: "claude-opus-5-5", effort: "medium", apiKey: "sk-test-not-real" });
    expect(p).toMatchObject({ name: "anthropic", model: "claude-opus-5-5" });
  });

  it("builds the Bedrock provider", () => {
    const p = bedrockProvider({ model: "anthropic.claude-opus-5-5", effort: "medium", region: "eu-west-1" });
    expect(p).toMatchObject({ name: "bedrock", model: "anthropic.claude-opus-5-5" });
    expect(p.price.input).toBe(4);
  });
});
