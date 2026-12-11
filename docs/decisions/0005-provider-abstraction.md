# ADR 0005: One LLM provider interface; Anthropic by default, Bedrock as an option

- Status: accepted
- Date: 2026-12-11

## Context

Some teams can call the Anthropic API directly; others must keep data in their own cloud account
and region (data residency, procurement), which on AWS means Amazon Bedrock. The agent loop,
budgets, timeouts and tests should not depend on which one is used.

## Decision

`src/llm/` defines a `Provider` interface: `complete({ system, messages, tools, maxTokens,
timeoutMs, signal })` returning content, stop reason, token usage and cost. It always has a
timeout and an output cap, and failures are typed `LlmError`s (timeout, rate_limited, auth,
unavailable, ...). `anthropic.ts` (default) and `bedrock.ts` share one Messages-API implementation;
config chooses between them (`KUBETRIAGE_LLM_PROVIDER`, `KUBETRIAGE_LLM_MODEL`). Prices come from a
table, overridable with `KUBETRIAGE_LLM_PRICE`, so the agent can bound each call's cost before
making it.

## Consequences

- The agent is tested against a scripted mock provider; CI's eval uses a canned-answer provider
  and a simulated outage provider, all through the same interface.
- Moving between Anthropic and Bedrock is a configuration change.
- Adding another vendor means implementing `complete()` and its error mapping; the agent's tool
  schema follows the Messages API shape, so a vendor with a different tool format needs an
  adapter.
- Cost figures are estimates from the price table, not invoices.
