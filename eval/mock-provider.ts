/**
 * The LLM stand-in for CI (`make eval EVAL_LLM=mock`). For each LLM scenario a canned answer
 * lives in `eval/scenarios/<id>/llm-mock.json`. Its claims name the evidence they rest on by kind
 * and text (`{"kind": "log", "contains": "bad address"}`) rather than by id, because ids such as
 * pod names and event numbers change from cluster to cluster. On its first call the provider
 * finds matching items in the evidence the agent sent and answers through `submit_finding` with
 * their ids. A selector that matches nothing leaves its claim uncited, so the verifier drops it
 * and the eval counts it.
 *
 * This checks the pipeline (escalation, agent loop, verifier, report, scoring) without network,
 * credentials or cost. It does not measure the model: run `make eval EVAL_LLM=real` for that.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CompleteRequest, CompleteResult, LlmContentBlock, Provider } from "../src/llm/types.js";
import { ZERO_USAGE } from "../src/llm/types.js";
import { EvidenceItemSchema, RootCauseSchema, type EvidenceItem } from "../src/types.js";

const Cite = z.strictObject({ kind: z.string().min(1), contains: z.string().min(1).optional() });
const CannedFinding = z.strictObject({
  rootCause: RootCauseSchema,
  summary: z.string().min(1),
  confidence: z.number().min(0).max(1),
  suggestedFix: z.string(),
  claims: z.array(z.strictObject({ text: z.string().min(1), cite: z.array(Cite).min(1) })).min(1),
});
export const CannedAnswerSchema = CannedFinding.extend({ alternatives: z.array(CannedFinding).max(2).default([]) });
export type CannedAnswer = z.infer<typeof CannedAnswerSchema>;

export const MOCK_FILE = "llm-mock.json";

export function loadCannedAnswer(scenarioDir: string): CannedAnswer | null {
  const file = join(scenarioDir, MOCK_FILE);
  return existsSync(file) ? CannedAnswerSchema.parse(JSON.parse(readFileSync(file, "utf8"))) : null;
}

/** Evidence items in the request: the initial prompt's `<evidence>` lines and tool results. */
export function evidenceIn(req: CompleteRequest): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  const add = (v: unknown) => {
    const r = EvidenceItemSchema.safeParse(v);
    if (r.success) items.push(r.data);
  };
  const tryJson = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  for (const m of req.messages) {
    const parts = typeof m.content === "string" ? [m.content] : (m.content ?? []).flatMap((b) => (b.type === "text" ? [b.text] : b.type === "tool_result" && typeof b.content === "string" ? [b.content] : []));
    for (const text of parts) {
      for (const line of text.split("\n")) if (line.startsWith('{"id":"ev:')) add(tryJson(line));
      const parsed = tryJson(text) as { evidence?: unknown[] } | undefined;
      for (const e of parsed?.evidence ?? []) add(e);
    }
  }
  return items;
}

/** Ids of the items each selector matches (kind, and text anywhere in the item, case-insensitive). */
export function resolveCites(cites: CannedAnswer["claims"][number]["cite"], items: readonly EvidenceItem[], perCite = 3): string[] {
  const ids = cites.flatMap((c) =>
    items
      .filter((i) => i.kind === c.kind && (!c.contains || JSON.stringify(i).toLowerCase().includes(c.contains.toLowerCase())))
      .slice(0, perCite)
      .map((i) => i.id),
  );
  return [...new Set(ids)];
}

export function mockProvider(answer: CannedAnswer, name = "canned"): Provider {
  let seq = 0;
  return {
    name: "mock",
    model: name,
    price: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
    complete(req: CompleteRequest): Promise<CompleteResult> {
      const items = evidenceIn(req);
      const finding = (f: z.infer<typeof CannedFinding>) => ({
        rootCause: f.rootCause,
        summary: f.summary,
        confidence: f.confidence,
        suggestedFix: f.suggestedFix,
        claims: f.claims.map((c) => ({ text: c.text, evidenceIds: resolveCites(c.cite, items) })),
      });
      const block: LlmContentBlock = {
        type: "tool_use",
        id: `toolu_mock_${++seq}`,
        name: "submit_finding",
        input: { ...finding(answer), alternatives: answer.alternatives.map(finding) },
      };
      return Promise.resolve({ content: [block], stopReason: "tool_use", usage: ZERO_USAGE, costUsd: 0, model: name });
    },
  };
}
