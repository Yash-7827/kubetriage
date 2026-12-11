/**
 * Markdown report for humans (FR-8, FR-9). Text from the cluster and the LLM is untrusted: it is
 * kept on one line, HTML-escaped and table-escaped, with `[` and `]` escaped so it cannot form a
 * link or an image (an image URL would be fetched by the viewer and could carry evidence out), and
 * code spans/blocks use fences longer than any backtick run inside them, so evidence cannot break
 * the report's layout.
 */
import type { TriageTarget } from "../target.js";
import type { Report, VerifiedFinding } from "../types.js";

/** One line of plain text: no newlines, no raw HTML, no links or images. */
export function inline(s: string): string {
  return s
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[[\]]/g, "\\$&");
}

function cell(s: string): string {
  return inline(s).replace(/\|/g, "\\|");
}

function longestRun(s: string): number {
  return Math.max(0, ...(s.match(/`+/g) ?? []).map((m) => m.length));
}

/** Inline code that survives backticks in the content. */
export function code(s: string): string {
  const one = s.replace(/\r?\n/g, " ");
  const fence = "`".repeat(longestRun(one) + 1);
  const pad = one.startsWith("`") || one.endsWith("`") ? " " : "";
  return `${fence}${pad}${one}${pad}${fence}`;
}

function block(s: string, lang: string): string {
  const fence = "`".repeat(Math.max(3, longestRun(s) + 1));
  return `${fence}${lang}\n${s}\n${fence}`;
}

export function targetLabel(t: TriageTarget): string {
  return t.kind === "deployment" ? `${t.namespace}/deployment/${t.name}` : `${t.namespace}/${t.name}`;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

function claims(f: VerifiedFinding, indent = ""): string[] {
  return f.claims.map((c) => `${indent}- ${inline(c.text)} (${c.evidenceIds.map(code).join(", ")})`);
}

function fix(f: VerifiedFinding): string[] {
  if (!f.suggestedFix) return [];
  if (f.fixWarning) {
    return ["", `> **Warning:** this suggested fix ${inline(f.fixWarning)}. Do not run it as-is.`, "", "**Suggested fix** (not executed):", "", block(f.suggestedFix, "text")];
  }
  const lang = /^kubectl\s/.test(f.suggestedFix) ? "sh" : "text";
  return ["", "**Suggested fix** (not executed; review before running):", "", block(f.suggestedFix, lang)];
}

const FLAG_TEXT: Record<Report["flags"][number], string> = {
  llm_unavailable: "The LLM was unavailable; this is the rules-only report.",
  budget_exhausted: "The LLM budget ran out; this is the rules-only report.",
  ambiguous: "The evidence is ambiguous: low confidence, no forced answer.",
};

export function renderMarkdown(r: Report): string {
  const out: string[] = [`# Triage: ${code(targetLabel(r.target))}`, ""];

  for (const f of r.flags) out.push(`> **${f}**: ${FLAG_TEXT[f]}`);
  if (r.llm?.outcome === "fallback" && r.llm.message) out.push(`> LLM: ${inline(r.llm.message)}`);
  if (r.flags.length > 0 || r.llm?.outcome === "fallback") out.push("");

  if (r.finding) {
    const f = r.finding;
    out.push(`## Root cause: ${code(f.rootCause)}`, "", `**Confidence:** ${f.confidence.toFixed(2)} (${pct(f.confidence)}) · **Path:** ${r.path}`, "", inline(f.summary), "", "**Evidence-backed claims:**", "", ...claims(f), ...fix(f));
  } else {
    out.push("## Root cause: not determined", "", "No rule or model produced a finding backed by evidence. See the evidence and flags above.", `**Path:** ${r.path}`);
  }

  if (r.alternatives.length > 0) {
    out.push("", "## Alternative hypotheses", "");
    r.alternatives.forEach((a, i) => {
      out.push(`${i + 1}. ${code(a.rootCause)}, confidence ${a.confidence.toFixed(2)}: ${inline(a.summary)}`, ...claims(a, "   "));
      if (a.suggestedFix) out.push(`   - Suggested fix: ${code(a.suggestedFix)}${a.fixWarning ? ` (**warning:** ${inline(a.fixWarning)}; do not run as-is)` : ""}`);
    });
  }

  if (r.evidence.length > 0) {
    out.push("", "## Evidence", "", "| ID | Summary |", "| --- | --- |", ...r.evidence.map((e) => `| ${code(e.id)} | ${cell(e.summary)} |`));
  }

  if (r.droppedClaims.length > 0 || r.downgraded.length > 0) {
    out.push("", "## Removed by the verifier", "");
    for (const d of r.droppedClaims) out.push(`- ${d.kind} (${code(d.rootCause)}): "${inline(d.text)}": ${inline(d.reason)}`);
    for (const d of r.downgraded) out.push(`- confidence of ${code(d.rootCause)} lowered from ${d.from.toFixed(2)} to ${d.to.toFixed(2)}: ${inline(d.reason)}`);
  }

  if (r.missingPermissions.length > 0) {
    out.push("", "## Missing permissions", "");
    for (const p of r.missingPermissions) out.push(`- ${code(`${p.verb} ${p.resource}`)}${p.namespace ? ` in namespace ${code(p.namespace)}` : ""}`);
  }

  const llm = r.llm ? `${r.llm.provider}/${r.llm.model}, ${r.llm.calls} call${r.llm.calls === 1 ? "" : "s"}` : "not called";
  out.push(
    "",
    "## Run",
    "",
    "| Path | LLM | Tokens (in / out) | Cost | Duration | Trace |",
    "| --- | --- | --- | --- | --- | --- |",
    `| ${r.path} | ${cell(llm)} | ${r.usage.inputTokens} / ${r.usage.outputTokens} | $${r.usage.costUsd.toFixed(4)} | ${Math.round(r.durationMs)} ms | ${code(r.traceId)} |`,
    "",
    `_kubetriage is read-only: nothing above was executed. Generated ${r.generatedAt}._`,
  );
  return out.join("\n") + "\n";
}
