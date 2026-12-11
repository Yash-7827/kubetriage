/**
 * The Helm chart must grant exactly what deploy/rbac.yaml grants (the reviewed source of truth),
 * bind ConfigMap reads only per namespace, and run the pod locked down. Renders the chart with
 * `helm template`; skipped where helm is not installed (CI installs it).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

interface Rule {
  apiGroups?: string[];
  resources?: string[];
  verbs?: string[];
}
interface Doc {
  kind?: string;
  metadata?: { name?: string; namespace?: string };
  roleRef?: { kind?: string; name?: string };
  subjects?: Array<{ kind: string; name: string; namespace?: string }>;
  rules?: Rule[];
  spec?: {
    template?: {
      spec?: {
        serviceAccountName?: string;
        securityContext?: Record<string, unknown>;
        containers?: Array<{ securityContext?: Record<string, unknown>; env?: Array<{ name: string; value?: string; valueFrom?: unknown }> }>;
      };
    };
  };
}

const CHART = fileURLToPath(new URL("../deploy/helm/kubetriage", import.meta.url));

function helmAvailable(): boolean {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function helmTemplate(set: string[]): string {
  return execFileSync("helm", ["template", "kubetriage", CHART, "--namespace", "kubetriage", ...set.flatMap((s) => ["--set", s])], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const token = (i = 0) => [`secretEnv[${i}].name=KUBETRIAGE_API_TOKEN`, `secretEnv[${i}].secretName=api`, `secretEnv[${i}].key=token`];

function render(...set: string[]): Doc[] {
  const out = helmTemplate(set);
  return parseAllDocuments(out)
    .map((d) => d.toJS() as Doc | null)
    .filter((d): d is Doc => d !== null);
}

function grants(rs: Rule[] = []): string[] {
  const out = new Set<string>();
  for (const r of rs) for (const g of r.apiGroups ?? []) for (const res of r.resources ?? []) for (const v of r.verbs ?? []) out.add(`${g}/${res}:${v}`);
  return [...out].sort();
}

const reference = parseAllDocuments(readFileSync(new URL("../deploy/rbac.yaml", import.meta.url), "utf8")).map((d) => d.toJS() as Doc);
const refRole = (name: string) => reference.find((d) => d.kind === "ClusterRole" && d.metadata?.name === name);

describe.skipIf(!helmAvailable())("helm chart (deploy/helm/kubetriage)", () => {
  const docs = render(
    "rbac.configMapReaderNamespaces={kt-05-missing-configmap-key,kt-12-probe-config-mixed}",
    "secretEnv[0].name=ANTHROPIC_API_KEY",
    "secretEnv[0].secretName=llm",
    "secretEnv[0].key=api-key",
    ...token(1),
  );
  const env = (d: Doc[]) => d.find((x) => x.kind === "Deployment")?.spec?.template?.spec?.containers?.[0]?.env ?? [];
  const role = (name: string) => docs.find((d) => d.kind === "ClusterRole" && d.metadata?.name === name);

  it("grants exactly what deploy/rbac.yaml grants", () => {
    for (const name of ["kubetriage-readonly", "kubetriage-configmap-reader"]) {
      expect(grants(role(name)?.rules), name).toEqual(grants(refRole(name)?.rules));
    }
    expect(docs.filter((d) => d.kind === "ClusterRole" || d.kind === "Role")).toHaveLength(2);
  });

  it("binds the read-only role cluster-wide and ConfigMap reads only in the listed namespaces", () => {
    const crbs = docs.filter((d) => d.kind === "ClusterRoleBinding");
    expect(crbs.map((b) => b.roleRef?.name)).toEqual(["kubetriage-readonly"]);
    expect(crbs[0]!.subjects).toEqual([{ kind: "ServiceAccount", name: "kubetriage", namespace: "kubetriage" }]);
    const rbs = docs.filter((d) => d.kind === "RoleBinding");
    expect(rbs.map((b) => [b.metadata?.namespace, b.roleRef?.name])).toEqual([
      ["kt-05-missing-configmap-key", "kubetriage-configmap-reader"],
      ["kt-12-probe-config-mixed", "kubetriage-configmap-reader"],
    ]);
  });

  it("creates no ConfigMap reader binding by default", () => {
    expect(render(...token()).filter((d) => d.kind === "RoleBinding")).toEqual([]);
  });

  it("never stores a Secret, and reads credentials from Secrets the user created", () => {
    expect(docs.filter((d) => d.kind === "Secret")).toEqual([]);
    const env = docs.find((d) => d.kind === "Deployment")?.spec?.template?.spec?.containers?.[0]?.env ?? [];
    expect(env.find((e) => e.name === "ANTHROPIC_API_KEY")).toEqual({ name: "ANTHROPIC_API_KEY", valueFrom: { secretKeyRef: { name: "llm", key: "api-key" } } });
  });

  it("runs as non-root with a read-only root filesystem and no capabilities", () => {
    const spec = docs.find((d) => d.kind === "Deployment")?.spec?.template?.spec;
    expect(spec?.serviceAccountName).toBe("kubetriage");
    expect(spec?.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000 });
    expect(spec?.containers?.[0]?.securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
  });

  it("refuses to render without an API token unless open access is explicitly allowed", () => {
    expect(() => helmTemplate([])).toThrow(/KUBETRIAGE_API_TOKEN/);
    expect(env(docs).find((e) => e.name === "KUBETRIAGE_ALLOW_UNAUTHENTICATED")).toBeUndefined();
    expect(env(render("auth.allowUnauthenticated=true")).find((e) => e.name === "KUBETRIAGE_ALLOW_UNAUTHENTICATED")).toEqual({ name: "KUBETRIAGE_ALLOW_UNAUTHENTICATED", value: "true" });
  });

  it("adds an ingress NetworkPolicy only when enabled, defaulting to the release namespace", () => {
    expect(docs.filter((d) => d.kind === "NetworkPolicy")).toEqual([]);
    const np = render(...token(), "networkPolicy.enabled=true").find((d) => d.kind === "NetworkPolicy") as { spec?: { policyTypes?: string[]; ingress?: Array<{ from?: unknown[] }> } } | undefined;
    expect(np?.spec?.policyTypes).toEqual(["Ingress"]);
    expect(np?.spec?.ingress?.[0]?.from).toEqual([{ podSelector: {} }]);
  });
});
