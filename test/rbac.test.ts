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
  roleRef?: { kind?: string; name?: string };
  rules?: Rule[];
}

const docs = parseAllDocuments(readFileSync(new URL("../deploy/rbac.yaml", import.meta.url), "utf8")).map((d) => d.toJS() as Doc);
const roles = docs.filter((d) => d.kind === "ClusterRole" || d.kind === "Role");
const rules = roles.flatMap((r) => r.rules ?? []);
const rulesOf = (name: string) => roles.find((r) => r.metadata?.name === name)?.rules ?? [];

/** Every (apiGroup, resource, verb) triple a set of rules grants. */
function grants(rs: Rule[]): Set<string> {
  const out = new Set<string>();
  for (const r of rs) for (const g of r.apiGroups ?? []) for (const res of r.resources ?? []) for (const v of r.verbs ?? []) out.add(`${g}/${res}:${v}`);
  return out;
}
const required = new Set(REQUIRED_PERMISSIONS.flatMap((p) => p.verbs.map((v) => `${p.apiGroup}/${p.resource}:${v}`)));

describe("deploy/rbac.yaml (CLAUDE.md constraints 1 and 2)", () => {
  it("defines the read-only ClusterRole bound cluster-wide and the ConfigMap reader that is not", () => {
    expect(roles.map((r) => r.metadata?.name).sort()).toEqual(["kubetriage-configmap-reader", "kubetriage-readonly"]);
    expect(docs.some((d) => d.kind === "ServiceAccount")).toBe(true);
    const crbs = docs.filter((d) => d.kind === "ClusterRoleBinding");
    expect(crbs.map((b) => b.roleRef?.name)).toEqual(["kubetriage-readonly"]);
  });

  it("grants only get and list", () => {
    for (const r of rules) for (const v of r.verbs ?? []) expect(["get", "list"]).toContain(v);
  });

  it("never grants Secrets, wildcards, resourceNames tricks or pod subresources that act on pods", () => {
    for (const r of rules) {
      expect(r.resources ?? []).not.toContain("secrets");
      expect(r.resources ?? []).not.toContain("*");
      expect(r.apiGroups ?? []).not.toContain("*");
      expect(r.verbs ?? []).not.toContain("*");
      expect(r.nonResourceURLs).toBeUndefined();
      for (const res of r.resources ?? []) expect(res).not.toMatch(/^pods\/(exec|attach|portforward|eviction|proxy)$/);
    }
  });

  it("does not grant ConfigMaps cluster-wide", () => {
    expect([...grants(rulesOf("kubetriage-readonly"))].filter((g) => g.startsWith("/configmaps"))).toEqual([]);
    expect([...grants(rulesOf("kubetriage-configmap-reader"))]).toEqual(["/configmaps:get"]);
  });

  it("grants exactly what the collector calls: nothing missing, nothing extra", () => {
    expect([...grants(rules)].sort()).toEqual([...required].sort());
  });
});
