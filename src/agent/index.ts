/**
 * LLM agent (SOW §5 step 4): resolves cases the rule engine found ambiguous. It starts from the
 * redacted bundle plus the rules' hints, may fetch more evidence with read-only tools, and must
 * answer through `submit_finding` with claims that cite evidence ids.
 *
 * Bounded on every axis: at most `maxSteps` model calls, a total token budget, a dollar cap and a
 * wall-clock deadline. Any timeout, error, refusal or exhausted budget returns a `fallback`
 * outcome so the caller can produce a rules-only report. `runAgent` never throws.
 */
import type { Logger } from "pino";
import type { AgentConfig } from "../config.js";
import type { ClusterReader } from "../collector/kube.js";
import { logger as rootLogger } from "../logger.js";
import { addUsage, LlmError, totalTokens, ZERO_USAGE, type LlmMessage, type Provider, type ToolResultBlock, type ToolUseBlock, type Usage } from "../llm/types.js";
import type { LogSource } from "../logsource/types.js";
import type { EngineOutcome } from "../rules/index.js";
import type { Downgrade, DroppedClaim, EvidenceItem, RedactedEvidenceBundle, VerifiedFinding } from "../types.js";
import { checkSubmission, SUBMIT_FINDING_TOOL } from "./finding.js";
import { initialPrompt, systemPrompt } from "./prompt.js";
import { READ_ONLY_TOOLS, ToolRunner } from "./tools.js";

export { ROOT_CAUSE_LABELS } from "./prompt.js";

/** Below this many output tokens a call cannot think and answer, so it is not worth making. */
export const MIN_CALL_TOKENS = 1024;
/** Read-only tool calls run per model response; the rest get an error result (API-server load). */
export const MAX_TOOL_CALLS_PER_STEP = 5;

export type FallbackReason =
  | "timeout" // the agent's deadline passed
  | "llm_error" // the provider failed (network, 5xx, auth, rate limit)
  | "refusal" // the model declined
  | "budget_exhausted" // token or cost budget spent, or output cut at max_tokens
  | "step_limit" // no valid finding within maxSteps
  | "internal_error"; // a bug in kubetriage, caught so triage still completes

export interface AgentUsage extends Usage {
  costUsd: number;
  calls: number;
}

interface Common {
  /** Evidence the agent fetched (redacted, with ids), in addition to the bundle's. */
  evidence: EvidenceItem[];
  usage: AgentUsage;
  steps: number;
  durationMs: number;
}

export type AgentOutcome =
  | (Common & { status: "ok"; finding: VerifiedFinding; alternatives: VerifiedFinding[]; droppedClaims: DroppedClaim[]; downgraded: Downgrade[] })
  | (Common & {
      status: "fallback";
      reason: FallbackReason;
      /** Report flag (SOW §8): budget_exhausted, or llm_unavailable for every other reason. */
      flag: "llm_unavailable" | "budget_exhausted";
      message: string;
    });

export interface AgentInput {
  bundle: RedactedEvidenceBundle;
  /** The rule engine's outcome; its results are given to the model as hints. */
  hints: EngineOutcome | null;
}

export interface AgentDeps {
  provider: Provider;
  reader: ClusterReader;
  logs: LogSource;
  logger?: Logger;
  now?: () => number;
}

class Stop extends Error {
  constructor(
    readonly reason: FallbackReason,
    message: string,
  ) {
    super(message);
  }
}

export async function runAgent(input: AgentInput, deps: AgentDeps, cfg: AgentConfig): Promise<AgentOutcome> {
  const now = deps.now ?? Date.now;
  const started = now();
  const log = deps.logger ?? rootLogger;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Stop("timeout", `agent deadline of ${cfg.timeoutMs} ms reached`)), cfg.timeoutMs);
  let tools: ToolRunner | undefined;
  let usage: AgentUsage = { ...ZERO_USAGE, costUsd: 0, calls: 0 };
  let steps = 0;

  const common = (): Common => ({ evidence: tools?.gathered ?? [], usage, steps, durationMs: Math.max(0, now() - started) });
  const fallback = (reason: FallbackReason, message: string): AgentOutcome => {
    const outcome: AgentOutcome = {
      ...common(),
      status: "fallback",
      reason,
      flag: reason === "budget_exhausted" ? "budget_exhausted" : "llm_unavailable",
      message,
    };
    log.warn({ path: "fallback", reason, message, steps, tokens: totalTokens(usage), costUsd: usage.costUsd, durationMs: outcome.durationMs }, "agent fell back");
    return outcome;
  };

  try {
    tools = new ToolRunner(input.bundle, deps);
    const { provider } = deps;
    const system = systemPrompt(cfg.maxSteps);
    const toolDefs = [...READ_ONLY_TOOLS, SUBMIT_FINDING_TOOL];
    const messages: LlmMessage[] = [{ role: "user", content: initialPrompt(input.bundle, input.hints) }];
    let previousRequestChars = 0;

    while (steps < cfg.maxSteps) {
      if (deadline.signal.aborted) throw deadline.signal.reason as Stop;
      const requestChars = system.length + JSON.stringify(toolDefs).length + JSON.stringify(messages).length;
      const maxTokens = nextCallTokens(cfg, usage, provider, requestChars, previousRequestChars);
      previousRequestChars = requestChars;
      if (maxTokens < MIN_CALL_TOKENS) {
        throw new Stop("budget_exhausted", `budget left for ${maxTokens} output tokens (tokens used ${totalTokens(usage)}/${cfg.tokenBudget}, cost $${usage.costUsd.toFixed(4)}/$${cfg.maxCostUsd})`);
      }
      const remainingMs = cfg.timeoutMs - (now() - started);
      steps++;
      const callStarted = now();
      const res = await provider
        .complete({ system, messages, tools: toolDefs, maxTokens, timeoutMs: Math.max(1, Math.min(cfg.callTimeoutMs, remainingMs)), signal: deadline.signal })
        .catch((err: unknown) => {
          if (deadline.signal.aborted) throw deadline.signal.reason as Stop;
          const e = err instanceof LlmError ? err : new LlmError("api", String(err));
          throw new Stop(e.kind === "timeout" ? "timeout" : "llm_error", `${provider.name} ${e.kind}: ${e.message}`);
        });
      usage = { ...addUsage(usage, res.usage), costUsd: usage.costUsd + res.costUsd, calls: usage.calls + 1 };
      log.info(
        { path: "llm", step: steps, model: res.model, stopReason: res.stopReason, ...res.usage, costUsd: res.costUsd, durationMs: now() - callStarted },
        "agent step",
      );

      if (res.stopReason === "refusal") throw new Stop("refusal", "the model declined the request");
      if (res.stopReason === "max_tokens") throw new Stop("budget_exhausted", `output cut at ${maxTokens} tokens`);
      messages.push({ role: "assistant", content: res.content });

      const calls = res.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
      if (calls.length === 0) {
        messages.push({ role: "user", content: "Call submit_finding with your answer now, citing evidence ids." });
        continue;
      }

      const results: ToolResultBlock[] = [];
      let reads = 0;
      for (const call of calls) {
        if (call.name === SUBMIT_FINDING_TOOL.name) {
          const runner = tools;
          const checked = checkSubmission(call.input, (id) => runner.has(id));
          if (checked.ok) {
            const outcome: AgentOutcome = { ...common(), status: "ok", finding: checked.finding, alternatives: checked.alternatives, droppedClaims: checked.dropped, downgraded: checked.downgraded };
            log.info(
              { path: "llm", rootCause: checked.finding.rootCause, confidence: checked.finding.confidence, steps, tokens: totalTokens(usage), costUsd: usage.costUsd, durationMs: outcome.durationMs },
              "agent finished",
            );
            return outcome;
          }
          results.push({ type: "tool_result", tool_use_id: call.id, content: checked.error, is_error: true });
        } else if (++reads > MAX_TOOL_CALLS_PER_STEP) {
          results.push({ type: "tool_result", tool_use_id: call.id, content: `not run: at most ${MAX_TOOL_CALLS_PER_STEP} tool calls per step`, is_error: true });
        } else {
          const out = await tools.run(call.name, call.input, deadline.signal);
          results.push({ type: "tool_result", tool_use_id: call.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
        }
      }
      messages.push({ role: "user", content: results });
    }
    throw new Stop("step_limit", `no valid finding within ${cfg.maxSteps} steps`);
  } catch (err) {
    if (err instanceof Stop) return fallback(err.reason, err.message);
    return fallback("internal_error", err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

/** Conservative characters-per-token ratio for estimating a request's input size. */
const CHARS_PER_TOKEN = 3;

/**
 * Output tokens the next call may use: the per-call cap, limited by the token budget and by the
 * dollars left after the next call's estimated input. That input is estimated from the request
 * size: what the previous call already sent is priced as a cache read, the rest as a cache write
 * (the dearest input rate), so the estimate errs high.
 */
export function nextCallTokens(cfg: AgentConfig, usage: AgentUsage, provider: Provider, requestChars: number, previousRequestChars: number): number {
  const { price } = provider;
  const newTokens = Math.max(0, requestChars - previousRequestChars) / CHARS_PER_TOKEN;
  const seenTokens = previousRequestChars / CHARS_PER_TOKEN;
  const inputTokens = newTokens + seenTokens;
  const inputCost = (newTokens * price.cacheWrite + seenTokens * price.cacheRead) / 1e6;
  const tokensLeft = cfg.tokenBudget - totalTokens(usage) - inputTokens;
  const byCost = Math.floor(((cfg.maxCostUsd - usage.costUsd - inputCost) * 1e6) / price.output);
  return Math.max(0, Math.floor(Math.min(cfg.maxTokensPerCall, tokensLeft, byCost)));
}
