/** The `submit_finding` tool: the agent's only way to answer, validated with Zod (FR-7). */
import { z } from "zod";
import type { LlmTool } from "../llm/types.js";
import { RootCauseSchema, type CitedClaim, type VerifiedFinding } from "../types.js";

const claimJson = {
  type: "object",
  properties: { text: { type: "string" }, evidenceIds: { type: "array", items: { type: "string" } } },
  required: ["text", "evidenceIds"],
  additionalProperties: false,
} as const;
const findingJson = {
  type: "object",
  properties: {
    rootCause: { type: "string", description: "kebab-case root-cause label" },
    summary: { type: "string", description: "One or two sentences for an on-call engineer" },
    confidence: { type: "number", description: "0 to 1" },
    claims: { type: "array", items: claimJson, description: "Each claim cites the evidence ids that support it" },
    suggestedFix: { type: "string", description: "Suggested change or kubectl command; never executed" },
  },
  required: ["rootCause", "summary", "confidence", "claims", "suggestedFix"],
  additionalProperties: false,
} as const;

export const SUBMIT_FINDING_TOOL: LlmTool = {
  name: "submit_finding",
  description: "Submit the root-cause finding (and up to two alternatives). Call exactly once, when done.",
  input_schema: {
    ...findingJson,
    properties: { ...findingJson.properties, alternatives: { type: "array", items: findingJson, description: "At most two" } },
    required: [...findingJson.required, "alternatives"],
    type: "object",
  },
  strict: true,
};

const ClaimInput = z.object({ text: z.string().min(1), evidenceIds: z.array(z.string()) });
const FindingInput = z.object({
  rootCause: RootCauseSchema,
  summary: z.string().min(1),
  confidence: z.number().min(0).max(1),
  claims: z.array(ClaimInput).min(1),
  suggestedFix: z.string(),
});
const SubmitInput = FindingInput.extend({ alternatives: z.array(FindingInput).max(2) });

export interface DroppedClaim {
  text: string;
  reason: string;
}

export type SubmitResult =
  | { ok: true; finding: VerifiedFinding; alternatives: VerifiedFinding[]; dropped: DroppedClaim[] }
  | { ok: false; error: string };

/**
 * Validates a submission. Ids the run has never seen are removed; a claim left with no valid id
 * is dropped (and reported). The main finding must keep at least one cited claim.
 */
export function checkSubmission(input: unknown, known: (id: string) => boolean): SubmitResult {
  const parsed = SubmitInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: `invalid finding: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  }
  const dropped: DroppedClaim[] = [];
  const unknownIds = new Set<string>();
  const cite = (f: z.infer<typeof FindingInput>): VerifiedFinding | null => {
    const claims: CitedClaim[] = [];
    for (const c of f.claims) {
      const ids = [...new Set(c.evidenceIds.filter((id) => known(id)))];
      c.evidenceIds.filter((id) => !known(id)).forEach((id) => unknownIds.add(id));
      if (ids.length > 0) claims.push({ text: c.text, evidenceIds: ids });
      else dropped.push({ text: c.text, reason: c.evidenceIds.length === 0 ? "no evidence cited" : `cites unknown evidence ${c.evidenceIds.join(", ")}` });
    }
    if (claims.length === 0) return null;
    const out: VerifiedFinding = { rootCause: f.rootCause, summary: f.summary, confidence: f.confidence, claims };
    if (f.suggestedFix.trim()) out.suggestedFix = f.suggestedFix.trim();
    return out;
  };
  const finding = cite(parsed.data);
  if (!finding) {
    return {
      ok: false,
      error: `no claim cites known evidence${unknownIds.size ? ` (unknown ids: ${[...unknownIds].join(", ")})` : ""}; cite the ids shown in the evidence`,
    };
  }
  const alternatives = parsed.data.alternatives.map(cite).filter((f): f is VerifiedFinding => f !== null);
  return { ok: true, finding, alternatives, dropped };
}
