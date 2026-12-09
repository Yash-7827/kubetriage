import { describe, expect, it } from "vitest";
import { livenessRestart } from "../../src/rules/liveness-restart.js";
import { cited, run } from "./load.js";

describe("rule: liveness-restart", () => {
  it("matches the kubelet's Killing 'failed liveness probe' event", () => {
    const r = run(livenessRestart, "liveness-restart");
    expect(r?.finding.rootCause).toBe("liveness-restart");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/indexer/);
    expect(cited(r)).toEqual(
      expect.arrayContaining(["ev:container:search-indexer-9b8c7d6e5-p0o9i/indexer", "ev:event:1", "ev:event:2"]),
    );
    expect(r?.finding.suggestedFix).toMatch(/startupProbe|initialDelaySeconds/);
  });

  it("is only partial when the probe port is declared and a mounted ConfigMap may be the cause (scenario 12)", () => {
    const r = run(livenessRestart, "probe-config-mixed");
    expect(r?.finding.confidence).toBe(0.6);
    expect(cited(r)).toContain("ev:ref:configmap:gateway-nginx");
  });

  it("does not fire on exit code 137 without a liveness kill", () => {
    expect(run(livenessRestart, "oom-killed.exit-137-not-oom")).toBeNull();
    expect(run(livenessRestart, "oom-killed")).toBeNull();
  });

  it("does not fire on readiness failures alone", () => {
    expect(run(livenessRestart, "readiness-failing")).toBeNull();
  });
});
