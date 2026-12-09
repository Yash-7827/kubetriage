import { describe, expect, it } from "vitest";
import { badRollout } from "../../src/rules/bad-rollout.js";
import { cited, run } from "./load.js";

describe("rule: bad-rollout", () => {
  it("matches a new revision failing while the previous one is healthy", () => {
    const r = run(badRollout, "bad-rollout");
    expect(r?.finding.rootCause).toBe("bad-rollout");
    expect(r?.finding.confidence).toBe(0.92);
    expect(r?.finding.summary).toMatch(/revision 2/);
    expect(r?.finding.summary).toMatch(/revision 1/);
    expect(cited(r)).toEqual(
      expect.arrayContaining([
        "ev:deployment:checkout",
        "ev:replicaset:checkout-7f8e9d0c1",
        "ev:replicaset:checkout-5a4b3c2d1",
        "ev:container:checkout-7f8e9d0c1-n3w00/checkout",
        "ev:log:checkout-7f8e9d0c1-n3w00/checkout:previous",
      ]),
    );
    // The fix is text only: kubetriage never executes it (CLAUDE.md constraint 1).
    expect(r?.finding.suggestedFix).toBe("kubectl -n kt-test rollout undo deployment/checkout --to-revision=1");
  });

  it("ignores a rollout that is still progressing normally", () => {
    expect(run(badRollout, "bad-rollout.rolling")).toBeNull();
  });

  it("ignores a deployment with only one revision (nothing to roll back to)", () => {
    expect(run(badRollout, "bad-rollout.single-revision")).toBeNull();
  });

  it("ignores pod-targeted bundles of a single-revision deployment", () => {
    expect(run(badRollout, "crashloop-exit")).toBeNull();
  });
});
