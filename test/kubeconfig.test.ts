import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadKubeConfig } from "../src/collector/kubeconfig.js";
import { KubeConfigError } from "../src/errors.js";

// A throwaway kubeconfig whose *current* context is a decoy "prod": loadKubeConfig must never use it.
const KUBECONFIG = `apiVersion: v1
kind: Config
current-context: prod
clusters:
  - name: desktop
    cluster: { server: "https://127.0.0.1:6443" }
  - name: prod
    cluster: { server: "https://prod.example.invalid" }
users:
  - name: dev
    user: { token: fake-token-for-tests }
contexts:
  - name: docker-desktop
    context: { cluster: desktop, user: dev }
  - name: prod
    context: { cluster: prod, user: dev }
`;

let file: string;

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), "kt-kubeconfig-")), "config");
  writeFileSync(file, KUBECONFIG);
  vi.stubEnv("KUBECONFIG", file);
  vi.stubEnv("KUBE_CONTEXT", undefined);
  vi.stubEnv("KUBERNETES_SERVICE_HOST", undefined);
  vi.stubEnv("KUBERNETES_SERVICE_PORT", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("loadKubeConfig", () => {
  it("selects an explicit context in memory and never writes the kubeconfig", () => {
    const { kc, source } = loadKubeConfig({ context: "docker-desktop" });
    expect(source).toBe("context:docker-desktop");
    expect(kc.getCurrentContext()).toBe("docker-desktop");
    expect(kc.getCurrentCluster()?.server).toBe("https://127.0.0.1:6443");
    expect(readFileSync(file, "utf8")).toBe(KUBECONFIG);
  });

  it("uses $KUBE_CONTEXT when no context is passed", () => {
    vi.stubEnv("KUBE_CONTEXT", "docker-desktop");
    expect(loadKubeConfig().kc.getCurrentContext()).toBe("docker-desktop");
  });

  it("prefers the explicit context over $KUBE_CONTEXT", () => {
    vi.stubEnv("KUBE_CONTEXT", "prod");
    expect(loadKubeConfig({ context: "docker-desktop" }).kc.getCurrentContext()).toBe("docker-desktop");
  });

  it("refuses to fall back to the kubeconfig's current context", () => {
    expect(() => loadKubeConfig()).toThrow(KubeConfigError);
    expect(() => loadKubeConfig()).toThrow(/current context is never used/);
  });

  it("rejects a context that is not in the kubeconfig", () => {
    expect(() => loadKubeConfig({ context: "staging" })).toThrow(/"staging" not found/);
  });

  it("uses in-cluster config inside a pod when no context is given", () => {
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.96.0.1");
    vi.stubEnv("KUBERNETES_SERVICE_PORT", "443");
    const { kc, source } = loadKubeConfig();
    expect(source).toBe("in-cluster");
    expect(kc.getCurrentCluster()?.server).toBe("https://10.96.0.1:443");
  });

  it("an explicit context wins over in-cluster config", () => {
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.96.0.1");
    expect(loadKubeConfig({ context: "docker-desktop" }).source).toBe("context:docker-desktop");
  });
});
