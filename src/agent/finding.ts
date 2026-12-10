/** The `submit_finding` tool: the agent's only way to answer, validated with Zod (FR-7). */
import { z } from "zod";
import type { LlmTool } from "../llm/types.js";
import { RootCauseSchema, type Downgrade, type DroppedClaim, type VerifiedFinding } from "../types.js";
import { verifyFindings } from "../verify/index.js";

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

export type SubmitResult =
  | { ok: true; finding: VerifiedFinding; alternatives: VerifiedFinding[]; dropped: DroppedClaim[]; downgraded: Downgrade[] }
  | { ok: false; error: string };

/**
 * Validates a submission and runs it through the verifier: unknown ids are removed, claims left
 * with none are dropped (and recorded), and a finding that lost claims is downgraded. The main
 * finding must keep at least one cited claim, or the model is asked to try again.
 */
export function checkSubmission(input: unknown, known: (id: string) => boolean): SubmitResult {
  const parsed = SubmitInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: `invalid finding: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  }
  const { alternatives, ...main } = parsed.data;
  const v = verifyFindings({ finding: main, alternatives }, known);
  if (!v.finding) {
    const unknownIds = [...new Set(main.claims.flatMap((c) => c.evidenceIds).filter((id) => !known(id)))];
    return {
      ok: false,
      error: `no claim cites known evidence${unknownIds.length ? ` (unknown ids: ${unknownIds.join(", ")})` : ""}; cite the ids shown in the evidence`,
    };
  }
  return { ok: true, finding: v.finding, alternatives: v.alternatives, dropped: v.dropped, downgraded: v.downgraded };
}
