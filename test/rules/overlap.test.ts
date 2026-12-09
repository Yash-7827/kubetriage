/**
 * Cross-rule behaviour (the precedence agreed for overlapping rules): for every fixture, which
 * rule wins at the engine's default threshold of 0.8, and none at all for the LLM-path cases.
 */
import { describe, expect, it } from "vitest";
import { RULES } from "../../src/rules/index.js";
import { CASES } from "../fixtures/cases.js";
import { fixture } from "./load.js";

const THRESHOLD = 0.8;

const EXPECTED_WINNER: Record<string, string | null> = {
  "oom-killed": "oom-killed",
  "oom-killed.recovered": null,
  "oom-killed.exit-137-not-oom": null,
  "image-pull-backoff": "image-pull-backoff",
  "image-pull-backoff.unauthorized": "image-pull-backoff",
  "image-pull-backoff.rate-limited": null,
  "image-pull-backoff.pulling": null,
  "missing-secret": "missing-secret",
  "missing-secret.key": "missing-secret",
  "missing-configmap-key": "missing-configmap-key",
  "missing-configmap-key.configmap": "missing-configmap-key",
  "readiness-failing": "readiness-failing",
  "readiness-failing.starting": null,
  "liveness-restart": "liveness-restart",
  "probe-config-mixed": null, // scenario 12: must reach the LLM
  unschedulable: "unschedulable",
  "unschedulable.node-selector": "unschedulable",
  "unschedulable.container-creating": null,
  "crashloop-exit": "crashloop-exit",
  "crashloop-exit.dependency": null, // scenario 11: must reach the LLM
  "crashloop-exit.oom": "oom-killed",
  "bad-rollout": "bad-rollout",
  "bad-rollout.rolling": null,
  "bad-rollout.single-revision": "crashloop-exit",
};

describe("rule precedence across all fixtures", () => {
  it("has an expectation for every fixture", () => {
    expect(Object.keys(EXPECTED_WINNER).sort()).toEqual(CASES.map((c) => c.file).sort());
  });

  it.each(Object.entries(EXPECTED_WINNER))("%s -> %s", (file, winner) => {
    const b = fixture(file);
    const results = RULES.map((r) => r.evaluate(b)).filter((r) => r !== null);
    const confident = results.filter((r) => r.finding.confidence >= THRESHOLD).sort((a, c) => c.finding.confidence - a.finding.confidence);
    expect(confident[0]?.rule ?? null).toBe(winner);
    // No tie at the top: precedence must be decided by the rules, not by registration order.
    if (confident.length > 1) expect(confident[0]?.finding.confidence).toBeGreaterThan(confident[1]?.finding.confidence ?? 0);
  });

  it.each(CASES.map((c) => c.file))("%s: every claim of every rule cites evidence that exists", (file) => {
    const b = fixture(file);
    const ids = new Set(b.items.map((i) => i.id));
    for (const rule of RULES) {
      const r = rule.evaluate(b);
      if (!r) continue;
      expect(r.rule).toBe(rule.name);
      expect(r.finding.rootCause).toBe(rule.name);
      expect(r.finding.claims.length).toBeGreaterThan(0);
      for (const c of r.finding.claims) {
        expect(c.evidenceIds.length, c.text).toBeGreaterThan(0);
        for (const id of c.evidenceIds) expect(ids.has(id), `${rule.name}: ${id}`).toBe(true);
      }
    }
  });

  it("rules are pure: same input, same output, input untouched", () => {
    for (const c of CASES) {
      const b = fixture(c.file);
      const before = JSON.stringify(b);
      for (const rule of RULES) expect(rule.evaluate(b)).toEqual(rule.evaluate(b));
      expect(JSON.stringify(b)).toBe(before);
    }
  });
});
