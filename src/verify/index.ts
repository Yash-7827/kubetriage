/**
 * Verifier (SOW §5 step 5, FR-7): every claim in a report must cite evidence ids that exist in
 * the run's evidence. Pure: no I/O.
 *
 * - An unknown id is removed from a claim. The claim is kept if it still cites something.
 * - A claim left with no valid id is dropped.
 * - A finding that lost claims is downgraded: its confidence is scaled by kept / total claims.
 * - A finding left with no cited claim is dropped.
 * Everything removed is recorded, so the report can say what was removed and why (SOW §8).
 */
import { fixWarning } from "./fix-guard.js";
import { VerifiedFindingSchema, type CitedClaim, type Downgrade, type DroppedClaim, type Finding, type VerifiedFinding } from "../types.js";

export type { Downgrade, DroppedClaim } from "../types.js";

/** Report alternatives are capped at 2 (FR-8). */
export const MAX_ALTERNATIVES = 2;

/** A set or map of known evidence ids, or a predicate. */
export type KnownIds = { has(id: string): boolean } | ((id: string) => boolean);

export interface VerifyResult {
  /** null when no claim cites existing evidence. */
  finding: VerifiedFinding | null;
  dropped: DroppedClaim[];
  downgrade: Downgrade | null;
}

export interface VerifiedSet {
  finding: VerifiedFinding | null;
  alternatives: VerifiedFinding[];
  dropped: DroppedClaim[];
  downgraded: Downgrade[];
}

const isKnown = (known: KnownIds) => (typeof known === "function" ? known : (id: string) => known.has(id));

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Checks one finding's claims against the known evidence ids. */
export function verifyFinding(finding: Finding, known: KnownIds): VerifyResult {
  const has = isKnown(known);
  const dropped: DroppedClaim[] = [];
  const claims: CitedClaim[] = [];
  const rootCause = finding.rootCause;

  for (const c of finding.claims) {
    const unique = [...new Set(c.evidenceIds)];
    const valid = unique.filter(has);
    const unknown = unique.filter((id) => !has(id));
    if (valid.length === 0) {
      dropped.push({
        kind: "claim",
        rootCause,
        text: c.text,
        reason: unknown.length === 0 ? "no evidence cited" : `cites unknown evidence ${unknown.join(", ")}`,
      });
      continue;
    }
    if (unknown.length > 0) dropped.push({ kind: "citation", rootCause, text: c.text, reason: `removed unknown evidence ${unknown.join(", ")}; claim kept` });
    claims.push({ text: c.text, evidenceIds: valid });
  }

  if (claims.length === 0) {
    dropped.push({ kind: "finding", rootCause, text: finding.summary, reason: "no claim cites existing evidence" });
    return { finding: null, dropped, downgrade: null };
  }

  const removed = finding.claims.length - claims.length;
  let confidence = finding.confidence;
  let downgrade: Downgrade | null = null;
  if (removed > 0) {
    confidence = round2((finding.confidence * claims.length) / finding.claims.length);
    downgrade = { rootCause, from: finding.confidence, to: confidence, reason: `${removed} of ${finding.claims.length} claims had no valid evidence` };
  }

  const out: VerifiedFinding = { rootCause, summary: finding.summary, confidence, claims };
  const fix = finding.suggestedFix?.trim();
  if (fix) {
    out.suggestedFix = fix;
    const warning = fixWarning(fix);
    if (warning) out.fixWarning = warning;
  }
  return { finding: VerifiedFindingSchema.parse(out), dropped, downgrade };
}

/**
 * Verifies a finding and its alternatives. Alternatives that repeat the main root cause (or each
 * other) are removed, and at most MAX_ALTERNATIVES are kept.
 */
export function verifyFindings(input: { finding: Finding | null; alternatives: readonly Finding[] }, known: KnownIds): VerifiedSet {
  const dropped: DroppedClaim[] = [];
  const downgraded: Downgrade[] = [];
  const check = (f: Finding): VerifiedFinding | null => {
    const r = verifyFinding(f, known);
    dropped.push(...r.dropped);
    if (r.downgrade) downgraded.push(r.downgrade);
    return r.finding;
  };

  const finding = input.finding ? check(input.finding) : null;
  const seen = new Set(finding ? [finding.rootCause] : []);
  const alternatives: VerifiedFinding[] = [];
  for (const alt of input.alternatives) {
    if (alternatives.length >= MAX_ALTERNATIVES) break;
    if (seen.has(alt.rootCause)) continue;
    const v = check(alt);
    if (!v) continue;
    seen.add(v.rootCause);
    alternatives.push(v);
  }
  return { finding, alternatives, dropped, downgraded };
}

/** Claims removed for lack of evidence (the "uncited claims" metric, SOW §9). */
export function uncitedClaimCount(dropped: readonly DroppedClaim[]): number {
  return dropped.filter((d) => d.kind === "claim").length;
}
