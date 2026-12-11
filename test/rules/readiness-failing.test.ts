import { describe, expect, it } from "vitest";
import { readinessFailing } from "../../src/rules/readiness-failing.js";
import { cited, run } from "./load.js";

describe("rule: readiness-failing", () => {
  it("matches a running, never-ready container whose probe targets an undeclared port", () => {
    const r = run(readinessFailing, "readiness-failing");
    expect(r?.finding.rootCause).toBe("readiness-failing");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/8080/);
    expect(r?.finding.summary).toMatch(/80\b/);
    expect(cited(r)).toEqual(expect.arrayContaining(["ev:container:frontend-8a7b6c5d4-f9g8h/nginx", "ev:event:1"]));
    expect(r?.finding.suggestedFix).toMatch(/readinessProbe/);
  });

  it("matches once failureThreshold failures are recorded, even inside the grace period (scenario 06 on kind)", () => {
    const r = run(readinessFailing, "readiness-failing.threshold");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/8080/);
  });

  it("ignores probe failures inside the start-up window", () => {
    expect(run(readinessFailing, "readiness-failing.starting")).toBeNull();
  });

  it("defers to liveness-restart when the liveness probe is also killing the container", () => {
    expect(run(readinessFailing, "probe-config-mixed")).toBeNull();
    expect(run(readinessFailing, "liveness-restart")).toBeNull();
  });

  it("ignores containers that are not running", () => {
    expect(run(readinessFailing, "crashloop-exit")).toBeNull();
  });
});
