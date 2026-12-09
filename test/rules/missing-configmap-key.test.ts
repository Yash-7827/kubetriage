import { describe, expect, it } from "vitest";
import { missingConfigMapKey } from "../../src/rules/missing-configmap-key.js";
import { cited, run } from "./load.js";

describe("rule: missing-configmap-key", () => {
  it("matches a key absent from an existing ConfigMap and names near-miss keys", () => {
    const r = run(missingConfigMapKey, "missing-configmap-key");
    expect(r?.finding.rootCause).toBe("missing-configmap-key");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/LOG_LEVEL.*app-config/);
    expect(cited(r)).toEqual(
      expect.arrayContaining(["ev:ref:configmap:app-config", "ev:configmap:app-config", "ev:container:catalog-6c8f7b9d4-abcde/api"]),
    );
    // The ConfigMap has `log_level`: keys are case-sensitive, worth saying.
    expect(r?.finding.claims.map((c) => c.text).join(" ")).toMatch(/log_level/);
  });

  it("matches a ConfigMap that does not exist at all", () => {
    const r = run(missingConfigMapKey, "missing-configmap-key.configmap");
    expect(r?.finding.confidence).toBe(0.85);
    expect(r?.finding.summary).toMatch(/ConfigMap "app-config" does not exist/);
  });

  it("does not claim Secret failures", () => {
    expect(run(missingConfigMapKey, "missing-secret")).toBeNull();
    expect(run(missingConfigMapKey, "missing-secret.key")).toBeNull();
  });

  it("ignores a healthy ConfigMap reference", () => {
    expect(run(missingConfigMapKey, "probe-config-mixed")).toBeNull();
  });
});
