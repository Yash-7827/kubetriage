/**
 * Pure parts of the eval harness (eval/run.ts): when a scenario has reached its failure state,
 * how a report is scored against expected.json, and the results table. No I/O, unit-tested in
 * test/eval.test.ts.
 */
import type { EvidenceBundle, Report } from "../src/types.js";
import type { Expected, WaitFor } from "./scenarios.js";

// ---- Failure state -------------------------------------------------------------------------

/**
 * Has the scenario reached the failure state its expected.json describes? Checked on the evidence
 * bundle, so it sees exactly what triage will see. Every condition given must hold.
 */
export function failureReached(bundle: EvidenceBundle, w: WaitFor): { ok: boolean; why: string } {
  const containers = bundle.items.flatMap((i) => (i.kind === "container" && !i.data.init ? [i.data] : []));
  const events = bundle.items.flatMap((i) => (i.kind === "event" ? [i.data] : []));
  const pods = bundle.items.flatMap((i) => (i.kind === "pod" ? [i.data] : []));
  const missing: string[] = [];

  if (w.restarts !== undefined) {
    const max = Math.max(0, ...containers.map((c) => c.restartCount));
    if (max < w.restarts) missing.push(`restarts ${max}/${w.restarts}`);
  }
  if (w.waitingReason) {
    const reasons = containers.flatMap((c) => (c.state.kind === "waiting" && c.state.reason ? [c.state.reason] : []));
    if (!reasons.some((r) => w.waitingReason!.includes(r))) missing.push(`waiting reason in [${w.waitingReason.join(", ")}] (now: ${reasons.join(", ") || "none"})`);
  }
  if (w.event) {
    const count = events.filter((e) => e.reason === w.event!.reason).reduce((n, e) => n + e.count, 0);
    const need = w.event.count ?? 1;
    if (count < need) missing.push(`event ${w.event.reason} ${count}/${need}`);
  }
  if (w.podPhase && !pods.some((p) => p.phase === w.podPhase)) missing.push(`a pod in phase ${w.podPhase}`);
  if (w.revisions !== undefined) {
    const revs = new Set(bundle.items.flatMap((i) => (i.kind === "replicaset" && i.data.revision !== undefined ? [i.data.revision] : [])));
    if (revs.size < w.revisions) missing.push(`revisions ${revs.size}/${w.revisions}`);
  }
  if (bundle.items.some((i) => i.kind === "not-found")) missing.push("target not found");
  return missing.length === 0 ? { ok: true, why: "failure state reached" } : { ok: false, why: `waiting for ${missing.join("; ")}` };
}

// ---- Scoring -------------------------------------------------------------------------------

export interface Row {
  scenario: string;
  expected: string;
  got: string | null;
  correct: boolean;
  expectedPath: Expected["expectedPath"];
  path: Report["path"];
  pathMatches: boolean;
  confidence: number | null;
  flags: Report["flags"];
  /** Claims the verifier dropped for lack of evidence. */
  uncitedClaims: number;
  durationMs: number;
  costUsd: number;
  tokens: number;
  /** false when the failure state was not reached before the deadline (triage ran anyway). */
  ready: boolean;
  note?: string;
}

export function score(scenario: string, expected: Expected, report: Report, ready: boolean): Row {
  const got = report.finding?.rootCause ?? null;
  return {
    scenario,
    expected: expected.rootCause,
    got,
    correct: got === expected.rootCause,
    expectedPath: expected.expectedPath,
    path: report.path,
    pathMatches: report.path === expected.expectedPath,
    confidence: report.finding?.confidence ?? null,
    flags: report.flags,
    uncitedClaims: report.droppedClaims.filter((d) => d.kind === "claim").length,
    durationMs: report.durationMs,
    costUsd: report.usage.costUsd,
    tokens: report.usage.inputTokens + report.usage.outputTokens,
    ready,
  };
}

/** Nearest-rank percentile (p in 0..100); NaN for an empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export interface Summary {
  total: number;
  correct: number;
  pathMatches: number;
  uncitedClaims: number;
  totalCostUsd: number;
  latency: Record<"all" | "rules" | "llm" | "fallback", { n: number; p50: number; p95: number }>;
}

export function summarize(rows: readonly Row[]): Summary {
  const lat = (rs: readonly Row[]) => {
    const d = rs.map((r) => r.durationMs);
    return { n: d.length, p50: percentile(d, 50), p95: percentile(d, 95) };
  };
  return {
    total: rows.length,
    correct: rows.filter((r) => r.correct).length,
    pathMatches: rows.filter((r) => r.pathMatches).length,
    uncitedClaims: rows.reduce((n, r) => n + r.uncitedClaims, 0),
    totalCostUsd: rows.reduce((n, r) => n + r.costUsd, 0),
    latency: {
      all: lat(rows),
      rules: lat(rows.filter((r) => r.path === "rules")),
      llm: lat(rows.filter((r) => r.path === "llm")),
      fallback: lat(rows.filter((r) => r.path === "fallback")),
    },
  };
}

/** SOW §7: at least 10 of 12 correct and no uncited claims. */
export const TARGETS = { minCorrect: 10, maxUncited: 0 } as const;

export function meetsTargets(s: Summary, total = 12): boolean {
  const minCorrect = Math.ceil((TARGETS.minCorrect / 12) * total);
  return s.correct >= minCorrect && s.uncitedClaims <= TARGETS.maxUncited;
}

// ---- results.md ----------------------------------------------------------------------------

export interface RunInfo {
  context: string;
  llm: string;
  generatedAt: string;
  gitSha?: string | undefined;
}

const ms = (n: number) => (Number.isNaN(n) ? "–" : `${Math.round(n)} ms`);
const usd = (n: number) => `$${n.toFixed(4)}`;
const yes = (b: boolean) => (b ? "yes" : "**no**");

export function renderResults(rows: readonly Row[], info: RunInfo): string {
  const s = summarize(rows);
  const ok = meetsTargets(s, rows.length);
  const lines = [
    "# kubetriage eval results",
    "",
    `Generated ${info.generatedAt} on \`${info.context}\`${info.gitSha ? ` at \`${info.gitSha.slice(0, 7)}\`` : ""}. LLM: ${info.llm}.`,
    "",
    "| Metric | Value | Target (SOW §7) |",
    "| --- | --- | --- |",
    `| Accuracy (correct root cause) | ${s.correct} / ${s.total} | ≥ ${Math.ceil((TARGETS.minCorrect / 12) * s.total)} / ${s.total} |`,
    `| Path as expected | ${s.pathMatches} / ${s.total} | rules for 01–10, llm for 11–12 |`,
    `| Uncited claims dropped by the verifier | ${s.uncitedClaims} | 0 |`,
    `| Latency p50 / p95, all | ${ms(s.latency.all.p50)} / ${ms(s.latency.all.p95)} | |`,
    `| Latency p50 / p95, rules path (n=${s.latency.rules.n}) | ${ms(s.latency.rules.p50)} / ${ms(s.latency.rules.p95)} | p95 < 3 s |`,
    `| Latency p50 / p95, LLM path (n=${s.latency.llm.n}) | ${ms(s.latency.llm.p50)} / ${ms(s.latency.llm.p95)} | p95 < 30 s |`,
    `| Cost, total | ${usd(s.totalCostUsd)} | rules $0; LLM ≤ $0.05 per triage |`,
    "",
    `**${ok ? "PASS" : "FAIL"}**: ${ok ? "meets" : "misses"} the accuracy and citation targets.`,
    "",
    "| Scenario | Expected | Got | Correct | Path (expected) | Confidence | Uncited | Latency | Cost | Flags |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (r) =>
        `| ${r.scenario}${r.ready ? "" : " ⚠"} | \`${r.expected}\` | ${r.got ? `\`${r.got}\`` : "–"} | ${yes(r.correct)} | ${r.path} (${r.expectedPath}) | ${r.confidence?.toFixed(2) ?? "–"} | ${r.uncitedClaims} | ${ms(r.durationMs)} | ${usd(r.costUsd)} | ${r.flags.join(", ") || "–"} |`,
    ),
  ];
  const notes = rows.filter((r) => !r.ready || r.note);
  if (notes.length > 0) {
    lines.push("", ...notes.map((r) => `- ${r.scenario}: ${[r.ready ? "" : "⚠ failure state not reached before the deadline; triaged anyway", r.note ?? ""].filter(Boolean).join("; ")}`));
  }
  lines.push(
    "",
    "Latency is the triage's own `durationMs` (collect, rules, LLM, verify), not the time spent waiting for the failure state.",
  );
  return lines.join("\n") + "\n";
}
