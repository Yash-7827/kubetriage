import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { REQUIRED_PERMISSIONS } from "../src/collector/kube.js";

interface Rule {
  apiGroups?: string[];
  resources?: string[];
  resourceNames?: string[];
  nonResourceURLs?: string[];
  verbs?: string[];
}
interface Doc {
  kind?: string;
  metadata?: { name?: string };
  rules?: Rule[];
}

const docs = parseAllDocuments(readFileSync(new URL("../deploy/rbac.yaml", import.meta.url), "utf8")).map((d) => d.toJS() as Doc);
const roles = docs.filter((d) => d.kind === "ClusterRole" || d.kind === "Role");
const rules = roles.flatMap((r) => r.rules ?? []);

describe("deploy/rbac.yaml (CLAUDE.md constraints 1 and 2)", () => {
  it("defines the read-only ClusterRole and binds it to the kubetriage ServiceAccount", () => {
    expect(roles.map((r) => r.metadata?.name)).toEqual(["kubetriage-readonly"]);
    expect(docs.some((d) => d.kind === "ServiceAccount")).toBe(true);
    expect(docs.some((d) => d.kind === "ClusterRoleBinding")).toBe(true);
  });

  it("grants only get, list and watch", () => {
    for (const r of rules) for (const v of r.verbs ?? []) expect(["get", "list", "watch"]).toContain(v);
  });

  it("never grants Secrets, wildcards, or pod subresources that act on pods", () => {
    for (const r of rules) {
      expect(r.resources ?? []).not.toContain("secrets");
      expect(r.resources ?? []).not.toContain("*");
      expect(r.apiGroups ?? []).not.toContain("*");
      expect(r.verbs ?? []).not.toContain("*");
      expect(r.nonResourceURLs).toBeUndefined();
      for (const res of r.resources ?? []) expect(res).not.toMatch(/^pods\/(exec|attach|portforward|eviction|proxy)$/);
    }
  });

  it.each(REQUIRED_PERMISSIONS.flatMap((p) => p.verbs.map((verb) => ({ ...p, verb }))))(
    "covers what the collector calls: $verb $apiGroup/$resource",
    ({ apiGroup, resource, verb }) => {
      const ok = rules.some((r) => (r.apiGroups ?? []).includes(apiGroup) && (r.resources ?? []).includes(resource) && (r.verbs ?? []).includes(verb));
      expect(ok).toBe(true);
    },
  );
});
