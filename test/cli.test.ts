import { describe, expect, it } from "vitest";
import { main, type CliIO } from "../src/cli.js";
import { loadKubeConfig } from "../src/collector/kubeconfig.js";
import { KubeConfigError } from "../src/errors.js";
import { EvidenceBundleSchema } from "../src/types.js";
import { FakeSecrets } from "./helpers/fake-secrets.js";
import { FakeCluster, NS, pod } from "./helpers/fake-cluster.js";

function io(cluster?: FakeCluster) {
  const out: string[] = [];
  const err: string[] = [];
  const contexts: Array<string | undefined> = [];
  const value: CliIO = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ...(cluster
      ? {
          deps: (ctx) => {
            contexts.push(ctx);
            return { reader: cluster, logs: cluster };
          },
        }
      : {}),
  };
  return { value, out, err, contexts };
}

const secret = new FakeSecrets(7).token(32);

function cluster(): FakeCluster {
  const c = new FakeCluster();
  c.pods.push(
    pod("api", "abc12", "q1w2e", { containers: [{ name: "app", image: "busybox:1.36.1", env: [{ name: "API_TOKEN", value: secret }] }] }, {
      phase: "Running",
      containerStatuses: [{ name: "app", image: "busybox:1.36.1", imageID: "", ready: true, restartCount: 0, state: { running: {} } }],
    }),
  );
  c.logs.set("api-abc12-q1w2e/app:current", `boot ok\nAuthorization: Bearer ${secret}\n`);
  return c;
}

describe("kubetriage collect", () => {
  it("prints a redacted, schema-valid bundle with --json", async () => {
    const t = io(cluster());
    const code = await main(["collect", `${NS}/api-abc12-q1w2e`, "--json", "--context", "docker-desktop"], t.value);
    expect(code).toBe(0);
    const json = t.out.join("\n");
    expect(json).not.toContain(secret);
    const bundle = EvidenceBundleSchema.parse(JSON.parse(json));
    expect(bundle.redaction.applied).toBe(true);
    expect(bundle.items.map((i) => i.id)).toContain("ev:log:api-abc12-q1w2e/app:current");
    expect(t.contexts).toEqual(["docker-desktop"]);
  });

  it("prints one line per evidence item without --json", async () => {
    const t = io(cluster());
    expect(await main(["collect", `${NS}/api-abc12-q1w2e`], t.value)).toBe(0);
    expect(t.out.join("\n")).toMatch(/ev:pod:api-abc12-q1w2e\s+Pod api-abc12-q1w2e is Running/);
    expect(t.out.join("\n")).not.toContain(secret);
  });

  it.each([
    [["collect"], 2],
    [["collect", "not-a-target"], 2],
    [["collect", `${NS}/x`, "--timeout", "soon"], 2],
    [["collect", `${NS}/x`, "--bogus"], 2],
    [["collect", "--help"], 0],
  ])("rejects bad usage %j with exit %i", async (argv, code) => {
    const t = io(cluster());
    expect(await main(argv, t.value)).toBe(code);
  });

  it("exits 2 with a clear message when no kube context is given", async () => {
    const t = io();
    const saved = { ...process.env };
    delete process.env.KUBE_CONTEXT;
    delete process.env.KUBERNETES_SERVICE_HOST;
    try {
      expect(await main(["collect", `${NS}/x`], t.value)).toBe(2);
    } finally {
      process.env = saved;
    }
    expect(t.err.join("\n")).toContain("no kube context");
  });
});

describe("loadKubeConfig", () => {
  it("refuses to fall back to the kubeconfig's current context", () => {
    expect(() => loadKubeConfig({ env: {} })).toThrow(KubeConfigError);
  });

  it("rejects a context that is not in the kubeconfig", () => {
    expect(() => loadKubeConfig({ context: "definitely-not-a-context", env: { KUBECONFIG: "/dev/null" } })).toThrow(/not found/);
  });
});
