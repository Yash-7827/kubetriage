import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLD, RULES, runRules, type Rule } from "../../src/rules/index.js";
import { claim } from "../../src/rules/types.js";
import { fixture } from "./load.js";

const bundle = fixture("oom-killed");
const CITE = "ev:container:report-worker-7d9f8c6b5-x2kq9/worker";

/** A stub rule that always answers with a fixed confidence. */
function stub(name: string, confidence: number | null): Rule {
  return {
    name,
    description: `stub ${name}`,
    evaluate: () =>
      confidence === null
        ? null
        : { rule: name, finding: { rootCause: name, summary: `${name} summary`, confidence, claims: [claim(`${name} claim`, CITE)] } },
  };
}

describe("rule engine", () => {
  it("defaults the threshold to 0.8", () => {
    expect(DEFAULT_THRESHOLD).toBe(0.8);
    expect(runRules(bundle, { rules: [] }).threshold).toBe(0.8);
  });

  it("returns the highest-confidence result, with up to two alternatives in order", () => {
    const out = runRules(bundle, { rules: [stub("a", 0.6), stub("b", 0.85), stub("c", null), stub("d", 0.7), stub("e", 0.5)] });
    expect(out.status).toBe("confident");
    expect(out.best?.rule).toBe("b");
    expect(out.alternatives.map((r) => r.rule)).toEqual(["d", "a"]);
    expect(out.results.map((r) => r.rule)).toEqual(["b", "d", "a", "e"]);
  });

  it("is confident at exactly the threshold", () => {
    expect(runRules(bundle, { rules: [stub("a", 0.8)] }).status).toBe("confident");
  });

  it("is ambiguous below the threshold but still reports the best guess", () => {
    const out = runRules(bundle, { rules: [stub("a", 0.79), stub("b", 0.5)] });
    expect(out).toMatchObject({ status: "ambiguous", reason: "below-threshold" });
    expect(out.best?.rule).toBe("a");
    expect(out.alternatives.map((r) => r.rule)).toEqual(["b"]);
  });

  it("is ambiguous with no best result when no rule matches", () => {
    const out = runRules(bundle, { rules: [stub("a", null)] });
    expect(out).toMatchObject({ status: "ambiguous", reason: "no-match", best: null, alternatives: [], results: [] });
  });

  it("does not force an answer when two rules tie at the top", () => {
    const out = runRules(bundle, { rules: [stub("a", 0.85), stub("b", 0.85)] });
    expect(out).toMatchObject({ status: "ambiguous", reason: "tie" });
    expect(out.best?.rule).toBe("a"); // registry order breaks the tie for display only
  });

  it("is confident when the tie is below the winner", () => {
    const out = runRules(bundle, { rules: [stub("a", 0.6), stub("b", 0.9), stub("c", 0.6)] });
    expect(out.status).toBe("confident");
    expect(out.alternatives.map((r) => r.rule)).toEqual(["a", "c"]);
  });

  it("honours a custom threshold", () => {
    const dep = fixture("crashloop-exit.dependency"); // crashloop-exit at 0.5
    expect(runRules(dep).status).toBe("ambiguous");
    expect(runRules(dep, { threshold: 0.5 })).toMatchObject({ status: "confident", best: { rule: "crashloop-exit" } });
    expect(runRules(fixture("bad-rollout"), { threshold: 0.95 })).toMatchObject({ status: "ambiguous", reason: "below-threshold" });
  });

  it.each([Number.NaN, -0.1, 1.01, Number.POSITIVE_INFINITY])("rejects threshold %s", (t) => {
    expect(() => runRules(bundle, { threshold: t })).toThrow(RangeError);
  });

  it("accepts the bounds 0 and 1", () => {
    expect(runRules(bundle, { threshold: 0, rules: [stub("a", 0.1)] }).status).toBe("confident");
    expect(runRules(bundle, { threshold: 1, rules: [stub("a", 0.99)] }).status).toBe("ambiguous");
  });

  it("skips a rule that throws, records it, and keeps going", () => {
    const boom: Rule = { name: "boom", description: "", evaluate: () => { throw new Error("rule bug"); } };
    const out = runRules(bundle, { rules: [boom, stub("a", 0.85)] });
    expect(out).toMatchObject({ status: "confident", best: { rule: "a" } });
    expect(out.errors).toEqual([{ rule: "boom", message: "rule bug" }]);
  });

  it("rejects invalid results instead of trusting them", () => {
    const wrongName: Rule = { ...stub("x", 0.9), name: "y" };
    const outOfRange = stub("over", 1.5);
    const uncited: Rule = {
      name: "uncited",
      description: "",
      evaluate: () => ({ rule: "uncited", finding: { rootCause: "uncited", summary: "s", confidence: 0.9, claims: [{ text: "t", evidenceIds: [] }] } }),
    };
    const out = runRules(bundle, { rules: [wrongName, outOfRange, uncited] });
    expect(out).toMatchObject({ status: "ambiguous", reason: "no-match" });
    expect(out.errors.map((e) => e.rule)).toEqual(["y", "over", "uncited"]);
  });

  it("runs the registry by default", () => {
    const out = runRules(bundle);
    expect(out).toMatchObject({ status: "confident", best: { rule: "oom-killed" } });
    expect(out.errors).toEqual([]);
    expect(RULES.length).toBe(9);
  });

  it("sends scenarios 11 and 12 to the LLM with their hypotheses", () => {
    expect(runRules(fixture("crashloop-exit.dependency"))).toMatchObject({ status: "ambiguous", reason: "below-threshold", best: { rule: "crashloop-exit" } });
    expect(runRules(fixture("probe-config-mixed"))).toMatchObject({ status: "ambiguous", reason: "below-threshold", best: { rule: "liveness-restart" } });
  });

  it("is pure: same input, same output, input untouched", () => {
    const b = fixture("bad-rollout");
    const before = JSON.stringify(b);
    expect(runRules(b)).toEqual(runRules(b));
    expect(JSON.stringify(b)).toBe(before);
  });
});
