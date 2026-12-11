import { describe, expect, it } from "vitest";
import { crashloopExit } from "../../src/rules/crashloop-exit.js";
import { cited, run } from "./load.js";

describe("rule: crashloop-exit", () => {
  it("matches a crash loop with a self-contained cause in the previous log", () => {
    const r = run(crashloopExit, "crashloop-exit");
    expect(r?.finding.rootCause).toBe("crashloop-exit");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/exit code 1/);
    expect(r?.finding.summary).toContain("DATABASE_URL");
    expect(cited(r)).toEqual(
      expect.arrayContaining(["ev:container:billing-api-2b3c4d5e6-m5n6b/api", "ev:log:billing-api-2b3c4d5e6-m5n6b/api:previous"]),
    );
  });

  it("matches between restarts, while the kubelet still reports the exit as terminated (scenario 03 on kind)", () => {
    const r = run(crashloopExit, "crashloop-exit.between-restarts");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/exit code 1/);
    expect(r?.finding.summary).toContain("DATABASE_URL");
    expect(r?.finding.claims[0]?.text).toMatch(/exited with code 1/);
    expect(cited(r)).toContain("ev:container:billing-api-2b3c4d5e6-m5n6b/api");
  });

  it("does not call a single exit a loop", () => {
    expect(run(crashloopExit, "crashloop-exit.first-run")).toBeNull();
  });

  it("drops to 0.5 when the log points at a dependency outside the pod (scenario 11)", () => {
    const r = run(crashloopExit, "crashloop-exit.dependency");
    expect(r?.finding.confidence).toBe(0.5);
    expect(r?.finding.summary).toMatch(/orders-database/);
  });

  it("leaves OOM kills to oom-killed", () => {
    expect(run(crashloopExit, "crashloop-exit.oom")).toBeNull();
    expect(run(crashloopExit, "oom-killed")).toBeNull();
  });

  it("leaves liveness kills to liveness-restart", () => {
    expect(run(crashloopExit, "liveness-restart")).toBeNull();
  });

  it("is only partial when the log gives no clear signal", () => {
    expect(run(crashloopExit, "oom-killed.exit-137-not-oom")?.finding.confidence).toBe(0.6);
  });

  it("ignores healthy and not-yet-started containers", () => {
    expect(run(crashloopExit, "oom-killed.recovered")).toBeNull();
    expect(run(crashloopExit, "image-pull-backoff")).toBeNull();
  });
});
