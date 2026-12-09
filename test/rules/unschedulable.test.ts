import { describe, expect, it } from "vitest";
import { unschedulable } from "../../src/rules/unschedulable.js";
import { cited, run } from "./load.js";

describe("rule: unschedulable", () => {
  it("matches a Pending pod with insufficient CPU", () => {
    const r = run(unschedulable, "unschedulable");
    expect(r?.finding.rootCause).toBe("unschedulable");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/insufficient cpu/i);
    expect(cited(r)).toEqual(expect.arrayContaining(["ev:pod:ml-batch-3c4d5e6f7-q8w7e", "ev:event:1"]));
    expect(cited(r)).toContain("ev:node:docker-desktop");
    expect(r?.finding.suggestedFix).toMatch(/resources\.requests\.cpu/);
  });

  it("names a node selector / affinity mismatch", () => {
    const r = run(unschedulable, "unschedulable.node-selector");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/node selector|affinity/i);
    expect(r?.finding.suggestedFix).toMatch(/nodeSelector|affinity/);
  });

  it("ignores a scheduled pod that is still creating its container", () => {
    expect(run(unschedulable, "unschedulable.container-creating")).toBeNull();
  });

  it("ignores running pods", () => {
    expect(run(unschedulable, "oom-killed")).toBeNull();
  });
});
