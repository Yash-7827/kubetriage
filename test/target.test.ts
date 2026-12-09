import { describe, expect, it } from "vitest";
import { parseTarget } from "../src/target.js";

describe("parseTarget", () => {
  it("parses <ns>/<pod>", () => {
    expect(parseTarget("kt-01-oom-killed/app-7d9f")).toEqual({
      kind: "pod",
      namespace: "kt-01-oom-killed",
      name: "app-7d9f",
    });
  });

  it("parses <ns>/deployment/<name>", () => {
    expect(parseTarget("shop/deployment/api")).toEqual({
      kind: "deployment",
      namespace: "shop",
      name: "api",
    });
  });

  it.each(["", "onlyns", "a/b/c", "ns/statefulset/x", "Bad_NS/pod", "ns/", "/pod", "a/deployment/b/c"])(
    "rejects %j",
    (input) => {
      expect(() => parseTarget(input)).toThrow();
    },
  );
});
