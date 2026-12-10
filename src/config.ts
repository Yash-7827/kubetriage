/**
 * Runtime configuration from the environment, validated with Zod (CLAUDE.md: Zod at every
 * external boundary). Secrets are not read here: the SDKs resolve their own credentials.
 */
import { z } from "zod";

const num = (def: number) => z.coerce.number().positive().default(def);

const EnvSchema = z.object({
  KUBETRIAGE_LLM_PROVIDER: z.enum(["anthropic", "bedrock"]).default("anthropic"),
  KUBETRIAGE_LLM_MODEL: z.string().min(1).optional(),
  KUBETRIAGE_LLM_EFFORT: z.enum(["low", "medium", "high"]).default("medium"),
  /** "<input>,<output>" USD per million tokens; cache rates derived (0.1x read, 1.25x write). */
  KUBETRIAGE_LLM_PRICE: z
    .string()
    .regex(/^\d+(\.\d+)?,\d+(\.\d+)?$/, 'expected "<input>,<output>" USD per million tokens')
    .optional(),
  AWS_REGION: z.string().optional(),
  KUBETRIAGE_AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(6).default(6),
  KUBETRIAGE_AGENT_TOKEN_BUDGET: z.coerce.number().int().positive().default(60_000),
  KUBETRIAGE_AGENT_MAX_COST_USD: num(0.05),
  KUBETRIAGE_AGENT_TIMEOUT_MS: num(25_000),
  KUBETRIAGE_LLM_CALL_TIMEOUT_MS: num(20_000),
  KUBETRIAGE_LLM_MAX_TOKENS_PER_CALL: z.coerce.number().int().positive().default(4096),
  KUBETRIAGE_RULE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  KUBETRIAGE_COLLECT_TIMEOUT_MS: num(15_000),
  /** Test switch: the LLM is "down", so every escalation must fall back to the rules-only report. */
  KUBETRIAGE_SIMULATE_LLM_OUTAGE: z
    .enum(["", "0", "1", "false", "true"])
    .default("")
    .transform((v) => v === "1" || v === "true"),
});

export interface LlmConfig {
  provider: "anthropic" | "bedrock";
  model: string;
  effort: "low" | "medium" | "high";
  price?: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined;
  region?: string | undefined;
}

export interface AgentConfig {
  /** Model calls per triage (SOW: step limit). At most 6. */
  maxSteps: number;
  /** Total tokens (input, cached input and output) across all calls of one triage. */
  tokenBudget: number;
  /** SOW §7: LLM path <= $0.05 per triage. */
  maxCostUsd: number;
  /** Wall-clock limit for the whole agent run (SOW §7: LLM path p95 < 30 s). */
  timeoutMs: number;
  callTimeoutMs: number;
  maxTokensPerCall: number;
}

export interface TriageConfig {
  /** Rule-engine confidence threshold (FR-5). */
  threshold: number;
  /** Evidence collection deadline (FR-2). */
  collectTimeoutMs: number;
  /** Swap the LLM provider for one that always fails (SOW §10 LLM-outage test). */
  simulateLlmOutage: boolean;
}

export interface Config {
  llm: LlmConfig;
  agent: AgentConfig;
  triage: TriageConfig;
}

/**
 * Sonnet 5.5 by default: with the SOW's $0.05 cap per LLM triage, Opus 5.5 could not afford even
 * one useful call on scenario 12's real evidence (~7k input tokens). Override with
 * KUBETRIAGE_LLM_MODEL.
 */
export const DEFAULT_MODEL = { anthropic: "claude-sonnet-5-5", bedrock: "anthropic.claude-sonnet-5-5" } as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = EnvSchema.parse(env);
  const price = e.KUBETRIAGE_LLM_PRICE?.split(",").map(Number);
  return {
    llm: {
      provider: e.KUBETRIAGE_LLM_PROVIDER,
      model: e.KUBETRIAGE_LLM_MODEL ?? DEFAULT_MODEL[e.KUBETRIAGE_LLM_PROVIDER],
      effort: e.KUBETRIAGE_LLM_EFFORT,
      price: price && { input: price[0]!, output: price[1]!, cacheRead: price[0]! * 0.1, cacheWrite: price[0]! * 1.25 },
      region: e.AWS_REGION,
    },
    agent: {
      maxSteps: e.KUBETRIAGE_AGENT_MAX_STEPS,
      tokenBudget: e.KUBETRIAGE_AGENT_TOKEN_BUDGET,
      maxCostUsd: e.KUBETRIAGE_AGENT_MAX_COST_USD,
      timeoutMs: e.KUBETRIAGE_AGENT_TIMEOUT_MS,
      callTimeoutMs: e.KUBETRIAGE_LLM_CALL_TIMEOUT_MS,
      maxTokensPerCall: e.KUBETRIAGE_LLM_MAX_TOKENS_PER_CALL,
    },
    triage: {
      threshold: e.KUBETRIAGE_RULE_THRESHOLD,
      collectTimeoutMs: e.KUBETRIAGE_COLLECT_TIMEOUT_MS,
      simulateLlmOutage: e.KUBETRIAGE_SIMULATE_LLM_OUTAGE,
    },
  };
}
