import { describe, expect, it } from "vitest";
import { imagePullBackoff } from "../../src/rules/image-pull-backoff.js";
import { cited, run } from "./load.js";

describe("rule: image-pull-backoff", () => {
  it("matches a tag that does not exist (manifest unknown)", () => {
    const r = run(imagePullBackoff, "image-pull-backoff");
    expect(r?.finding.rootCause).toBe("image-pull-backoff");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toContain("nginx:1.27.3-does-not-exist");
    expect(r?.finding.summary).toMatch(/does not exist/);
    expect(cited(r)).toEqual(expect.arrayContaining(["ev:container:web-5f6d7c8b9-k3m4n/web", "ev:event:2"]));
    expect(r?.finding.suggestedFix).toMatch(/set image deployment\/web/);
  });

  it("matches access denied, suggesting an imagePullSecret", () => {
    const r = run(imagePullBackoff, "image-pull-backoff.unauthorized");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/denied/);
    expect(r?.finding.suggestedFix).toMatch(/imagePullSecrets/);
  });

  it("is only partial for a registry rate limit (transient, outside the pod)", () => {
    const r = run(imagePullBackoff, "image-pull-backoff.rate-limited");
    expect(r?.finding.confidence).toBe(0.6);
    expect(r?.finding.summary).toMatch(/rate limit/);
  });

  it("ignores a pull that is still in progress", () => {
    expect(run(imagePullBackoff, "image-pull-backoff.pulling")).toBeNull();
  });
});
