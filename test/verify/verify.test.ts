import { describe, expect, it } from "vitest";
import { RULES } from "../../src/rules/index.js";
import type { Finding } from "../../src/types.js";
import { MAX_ALTERNATIVES, uncitedClaimCount, verifyFinding, verifyFindings } from "../../src/verify/index.js";
import { fixture } from "../rules/load.js";

const KNOWN = new Set(["ev:pod:web", "ev:event:1", "ev:log:web/app:previous"]);

const f = (over: Partial<Finding> = {}): Finding => ({
  rootCause: "oom-killed",
  summary: "The container was OOM killed.",
  confidence: 0.8,
  claims: [
    { text: "Last state OOMKilled.", evidenceIds: ["ev:pod:web"] },
    { text: "Kubelet event.", evidenceIds: ["ev:event:1"] },
  ],
  suggestedFix: "kubectl -n app set resources deployment/web --limits=memory=512Mi",
  ...over,
});

describe("verifyFinding", () => {
  it("keeps a fully cited finding unchanged", () => {
    const r = verifyFinding(f(), KNOWN);
    expect(r.finding).toEqual(f());
    expect(r.dropped).toEqual([]);
    expect(r.downgrade).toBeNull();
  });

  it("drops a claim with no evidence and downgrades the finding's confidence", () => {
    const r = verifyFinding(f({ claims: [...f().claims, { text: "Memory leak in v2.", evidenceIds: [] }] }), KNOWN);
    expect(r.finding?.claims.map((c) => c.text)).toEqual(["Last state OOMKilled.", "Kubelet event."]);
    expect(r.dropped).toEqual([{ kind: "claim", rootCause: "oom-killed", text: "Memory leak in v2.", reason: "no evidence cited" }]);
    // 2 of 3 claims kept: 0.8 * 2/3 = 0.53
    expect(r.finding?.confidence).toBe(0.53);
    expect(r.downgrade).toEqual({ rootCause: "oom-killed", from: 0.8, to: 0.53, reason: "1 of 3 claims had no valid evidence" });
  });

  it("drops a claim that cites only ids not in the evidence", () => {
    const r = verifyFinding(f({ claims: [f().claims[0]!, { text: "Node is under memory pressure.", evidenceIds: ["ev:node:made-up"] }] }), KNOWN);
    expect(r.dropped).toEqual([{ kind: "claim", rootCause: "oom-killed", text: "Node is under memory pressure.", reason: "cites unknown evidence ev:node:made-up" }]);
    expect(r.finding?.confidence).toBe(0.4);
    expect(uncitedClaimCount(r.dropped)).toBe(1);
  });

  it("removes unknown ids from a claim that still cites real evidence, and records it", () => {
    const r = verifyFinding(f({ claims: [{ text: "OOM.", evidenceIds: ["ev:pod:web", "ev:pod:ghost", "ev:pod:web"] }] }), KNOWN);
    expect(r.finding?.claims).toEqual([{ text: "OOM.", evidenceIds: ["ev:pod:web"] }]);
    expect(r.finding?.confidence).toBe(0.8);
    expect(r.dropped).toEqual([{ kind: "citation", rootCause: "oom-killed", text: "OOM.", reason: "removed unknown evidence ev:pod:ghost; claim kept" }]);
    expect(uncitedClaimCount(r.dropped)).toBe(0);
  });

  it("drops the whole finding when no claim is cited", () => {
    const r = verifyFinding(f({ claims: [{ text: "Guess.", evidenceIds: [] }] }), KNOWN);
    expect(r.finding).toBeNull();
    expect(r.dropped.map((d) => d.kind)).toEqual(["claim", "finding"]);
    expect(r.dropped[1]).toMatchObject({ text: "The container was OOM killed.", reason: "no claim cites existing evidence" });
  });

  it("omits a blank suggested fix and accepts a predicate", () => {
    const r = verifyFinding(f({ suggestedFix: "  " }), (id) => KNOWN.has(id));
    expect(r.finding).not.toHaveProperty("suggestedFix");
  });
});

describe("verifyFindings", () => {
  it("drops uncited alternatives, repeats of the main cause, and keeps at most two", () => {
    const alt = (rootCause: string, cited = true): Finding => f({ rootCause, claims: [{ text: rootCause, evidenceIds: cited ? ["ev:event:1"] : [] }] });
    const v = verifyFindings({ finding: f(), alternatives: [alt("oom-killed"), alt("bad-rollout", false), alt("liveness-restart"), alt("liveness-restart"), alt("unschedulable"), alt("crashloop-exit")] }, KNOWN);
    expect(v.alternatives.map((a) => a.rootCause)).toEqual(["liveness-restart", "unschedulable"]);
    expect(v.alternatives).toHaveLength(MAX_ALTERNATIVES);
    expect(v.dropped.map((d) => `${d.kind}:${d.rootCause}`)).toEqual(["claim:bad-rollout", "finding:bad-rollout"]);
  });

  it("returns no finding when there is none", () => {
    expect(verifyFindings({ finding: null, alternatives: [] }, KNOWN)).toEqual({ finding: null, alternatives: [], dropped: [], downgraded: [] });
  });

  it("passes every rule's finding on its own fixture untouched (rules always cite)", () => {
    for (const [rule, name] of RULES.map((r) => [r, r.name] as const)) {
      const bundle = fixture(name);
      const result = rule.evaluate(bundle);
      if (!result) continue;
      const v = verifyFinding(result.finding, new Set(bundle.items.map((i) => i.id)));
      expect(v.finding, name).toEqual(result.finding);
      expect(v.dropped, name).toEqual([]);
    }
  });
});
