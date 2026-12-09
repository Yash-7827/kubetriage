import { describe, expect, it } from "vitest";
import { oomKilled } from "../../src/rules/oom-killed.js";
import { cited, run } from "./load.js";

describe("rule: oom-killed", () => {
  it("matches a crash-looping container whose last termination was OOMKilled", () => {
    const r = run(oomKilled, "oom-killed");
    expect(r?.finding.rootCause).toBe("oom-killed");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/worker.*OOMKilled.*32Mi/);
    expect(cited(r)).toContain("ev:container:report-worker-7d9f8c6b5-x2kq9/worker");
    expect(r?.finding.suggestedFix).toMatch(/resources\.limits\.memory/);
    expect(r?.finding.suggestedFix).toContain("deployment/report-worker");
  });

  it("ignores a container that was OOMKilled once but is running and ready again", () => {
    expect(run(oomKilled, "oom-killed.recovered")).toBeNull();
  });

  it("does not treat exit code 137 alone as OOM (could be a liveness kill or SIGKILL)", () => {
    expect(run(oomKilled, "oom-killed.exit-137-not-oom")).toBeNull();
  });

  it("also covers the crashloop fixture whose last state is OOMKilled", () => {
    expect(run(oomKilled, "crashloop-exit.oom")?.finding.confidence).toBe(0.85);
  });
});
