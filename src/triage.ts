/**
 * The triage pipeline (SOW §5): collect -> redact -> rules -> agent (only when the rules are
 * ambiguous) -> verify -> report. Shared by the CLI and the HTTP server.
 *
 * LLM failures never fail a triage: a timeout, provider error, refusal or exhausted budget gives
 * the rules-only report with path `fallback` and a flag (SOW §8). The LLM provider is created
 * lazily, only when the rules escalate, so the rules path needs no credentials.
 */
import type { Logger } from "pino";
import { runAgent, type AgentOutcome } from "./agent/index.js";
import { collect, type CollectDeps } from "./collector/index.js";
import type { AgentConfig, TriageConfig } from "./config.js";
import { outageProvider, totalTokens, type Provider } from "./llm/index.js";
import { childLogger, newTraceId } from "./logger.js";
import { redactBundle } from "./redact/index.js";
import { runRules, type EngineOutcome } from "./rules/index.js";
import type { TriageTarget } from "./target.js";
import { ReportSchema, type EvidenceItem, type Finding, type Report, type ReportFlag, type TriagePath } from "./types.js";
import { uncitedClaimCount, verifyFindings } from "./verify/index.js";

export interface TriageDeps extends CollectDeps {
  /** Creates the LLM provider. Called only when the rules escalate. */
  provider: () => Provider;
  agent: AgentConfig;
}

export interface TriageOptions extends Partial<TriageConfig> {
  /** "off" never calls the LLM: an ambiguous case gets the rules-only report. Default "auto". */
  llm?: "auto" | "off";
  traceId?: string;
  logger?: Logger;
  now?: () => number;
}

const DEFAULT_THRESHOLD = 0.8;

export async function triage(target: TriageTarget, deps: TriageDeps, opts: TriageOptions = {}): Promise<Report> {
  const now = opts.now ?? Date.now;
  const started = now();
  const traceId = opts.traceId ?? newTraceId();
  const log = opts.logger ?? childLogger(traceId);
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;

  const raw = await collect(target, deps, opts.collectTimeoutMs === undefined ? {} : { timeoutMs: opts.collectTimeoutMs });
  const bundle = redactBundle(raw);
  const rules = runRules(bundle, { threshold });
  log.info(
    { target, items: bundle.items.length, rules: rules.status, ...(rules.status === "ambiguous" ? { reason: rules.reason } : {}), best: rules.best?.rule ?? null },
    "rules evaluated",
  );

  let path: TriagePath = "rules";
  let agent: AgentOutcome | null = null;
  let providerInfo: { name: string; model: string } | null = null;
  const flags = new Set<ReportFlag>();
  let chosen = rulesOnly(rules);

  if (rules.status === "ambiguous" && opts.llm !== "off") {
    const created = makeProvider(deps, opts.simulateLlmOutage === true);
    if ("error" in created) {
      // The provider could not even be built (bad config): same as an LLM outage.
      path = "fallback";
      flags.add("llm_unavailable");
      providerInfo = { name: "unknown", model: "unknown" };
      log.warn({ path, err: created.error }, "LLM provider unavailable");
      return finish(created.error);
    }
    providerInfo = { name: created.provider.name, model: created.provider.model };
    agent = await runAgent({ bundle, hints: rules }, { provider: created.provider, reader: deps.reader, logs: deps.logs, logger: log }, deps.agent);
    if (agent.status === "ok") {
      path = "llm";
      chosen = { finding: agent.finding, alternatives: agent.alternatives };
    } else {
      path = "fallback";
      flags.add(agent.flag);
    }
  }
  return finish();

  function finish(providerError?: string): Report {
    const evidence = new Map<string, EvidenceItem>();
    for (const it of [...bundle.items, ...(agent?.evidence ?? [])]) if (!evidence.has(it.id)) evidence.set(it.id, it);

    // The verifier runs on every path, rules included, against all evidence this run holds.
    let v = verifyFindings(chosen, evidence);
    if (path === "llm" && !v.finding) {
      // Cannot happen after the agent's own check; if it does, never report an uncited answer.
      path = "fallback";
      flags.add("llm_unavailable");
      v = verifyFindings(rulesOnly(rules), evidence);
    }

    const agentOk = agent?.status === "ok" ? agent : null;
    const dropped = [...(agentOk?.droppedClaims ?? []), ...v.dropped];
    const downgraded = [...(agentOk?.downgraded ?? []), ...v.downgraded];
    const finding = v.finding;
    if (!finding || finding.confidence < threshold || (rules.status === "ambiguous" && rules.reason === "tie" && path !== "llm")) flags.add("ambiguous");

    const cited = new Set([finding, ...v.alternatives].flatMap((f) => f?.claims.flatMap((c) => c.evidenceIds) ?? []));
    const usage = agent?.usage;
    const durationMs = Math.max(0, now() - started);

    const llm: Report["llm"] =
      providerInfo === null
        ? null
        : {
            provider: providerInfo.name,
            model: providerInfo.model,
            steps: agent?.steps ?? 0,
            calls: agent?.usage.calls ?? 0,
            outcome: path === "llm" ? "ok" : "fallback",
            ...(agent?.status === "fallback" ? { reason: agent.reason, message: agent.message } : {}),
            ...(providerError !== undefined ? { reason: "llm_error", message: providerError } : {}),
          };

    const report = ReportSchema.parse({
      schemaVersion: 1,
      traceId,
      target,
      generatedAt: new Date(started).toISOString(),
      path,
      threshold,
      finding,
      alternatives: v.alternatives,
      droppedClaims: dropped,
      downgraded,
      flags: [...flags].sort(),
      missingPermissions: missingPermissions(bundle.items),
      evidence: [...evidence.values()].filter((e) => cited.has(e.id)),
      llm,
      usage: {
        inputTokens: usage ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : 0,
        outputTokens: usage?.outputTokens ?? 0,
        costUsd: usage?.costUsd ?? 0,
      },
      durationMs,
    });

    log.info(
      {
        path: report.path,
        rootCause: finding?.rootCause ?? null,
        confidence: finding?.confidence ?? null,
        flags: report.flags,
        tokens: usage ? totalTokens(usage) : 0,
        costUsd: report.usage.costUsd,
        uncitedClaims: uncitedClaimCount(dropped),
        durationMs,
      },
      "triage complete",
    );
    return report;
  }
}

/** The rules' answer: the best result (even below the threshold) and the runners-up. */
function rulesOnly(rules: EngineOutcome): { finding: Finding | null; alternatives: Finding[] } {
  return { finding: rules.best?.finding ?? null, alternatives: rules.alternatives.map((r) => r.finding) };
}

function makeProvider(deps: TriageDeps, simulateOutage: boolean): { provider: Provider } | { error: string } {
  if (simulateOutage) return { provider: outageProvider() };
  try {
    return { provider: deps.provider() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function missingPermissions(items: readonly EvidenceItem[]): Report["missingPermissions"] {
  const out = new Map<string, Report["missingPermissions"][number]>();
  for (const it of items) {
    if (it.kind !== "missing-permission") continue;
    const { verb, resource, namespace } = it.data;
    out.set(`${verb} ${resource} ${namespace ?? ""}`, { verb, resource, ...(namespace !== undefined ? { namespace } : {}) });
  }
  return [...out.values()];
}

