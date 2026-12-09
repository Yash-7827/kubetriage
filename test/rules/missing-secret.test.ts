import { describe, expect, it } from "vitest";
import { missingSecret } from "../../src/rules/missing-secret.js";
import { cited, run } from "./load.js";

describe("rule: missing-secret", () => {
  it("matches a Secret that does not exist, from the kubelet error (Secrets are never read)", () => {
    const r = run(missingSecret, "missing-secret");
    expect(r?.finding.rootCause).toBe("missing-secret");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toContain('Secret "db-credentials"');
    expect(cited(r)).toEqual(
      expect.arrayContaining(["ev:container:orders-api-6c8f7b9d4-abcde/api", "ev:ref:secret:db-credentials", "ev:event:1"]),
    );
    expect(r?.finding.suggestedFix).toMatch(/kubectl -n kt-test create secret generic db-credentials/);
  });

  it("matches a key missing from an existing Secret", () => {
    const r = run(missingSecret, "missing-secret.key");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/key "password"/);
  });

  it("does not claim ConfigMap failures", () => {
    expect(run(missingSecret, "missing-configmap-key")).toBeNull();
    expect(run(missingSecret, "missing-configmap-key.configmap")).toBeNull();
  });

  it("never puts a secret value in the suggested fix", () => {
    expect(run(missingSecret, "missing-secret")?.finding.suggestedFix).toMatch(/<value>/);
  });
});
