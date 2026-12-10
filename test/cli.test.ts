import { afterEach, describe, expect, it, vi } from "vitest";
import { main, type CliIO } from "../src/cli.js";
import { EvidenceBundleSchema, ReportSchema } from "../src/types.js";
import { CASES } from "./fixtures/cases.js";
import { calls, finding, MockProvider, toolUse, type Step } from "./helpers/mock-provider.js";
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
    vi.stubEnv("KUBE_CONTEXT", undefined);
    vi.stubEnv("KUBERNETES_SERVICE_HOST", undefined);
    const t = io();
    expect(await main(["collect", `${NS}/x`], t.value)).toBe(2);
    expect(t.err.join("\n")).toContain("no kube context");
  });

  it.each(["0", "-5", "1.5"])("rejects --timeout %s", async (v) => {
    const t = io(cluster());
    expect(await main(["collect", `${NS}/x`, `--timeout=${v}`], t.value)).toBe(2);
    expect(t.err.join("\n")).toContain("--timeout must be a positive integer");
  });

  it("passes --timeout to the collector", async () => {
    const c = cluster();
    c.failures.set("listEvents", "hang");
    const t = io(c);
    const started = Date.now();
    expect(await main(["collect", `${NS}/api-abc12-q1w2e`, "--json", "--timeout", "100"], t.value)).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(t.out.join("\n")).toContain("Collection deadline reached");
  });

  it("lets unexpected setup errors propagate (only KubeConfigError is a usage error)", async () => {
    const t = io();
    t.value.deps = () => {
      throw new Error("boom");
    };
    await expect(main(["collect", `${NS}/x`], t.value)).rejects.toThrow("boom");
  });
});

describe("kubetriage <target>", () => {
  /** CLI IO over a fixture case's cluster, with a scripted provider and an isolated environment. */
  function triageIO(file: string, script: Step[] = [], env: NodeJS.ProcessEnv = {}) {
    const c = CASES.find((x) => x.file === file)!;
    const t = io(c.cluster());
    const provider = new MockProvider(script);
    const created: string[] = [];
    t.value.env = env;
    t.value.provider = (cfg) => {
      created.push(cfg.model);
      return provider;
    };
    const label = c.target.kind === "deployment" ? `${c.target.namespace}/deployment/${c.target.name}` : `${c.target.namespace}/${c.target.name}`;
    return { ...t, provider, created, label };
  }

  it("prints a markdown report for a case the rules answer, without creating a provider", async () => {
    const t = triageIO("oom-killed");
    expect(await main([t.label, "--context", "docker-desktop"], t.value)).toBe(0);
    const md = t.out.join("\n");
    expect(md).toContain("## Root cause: `oom-killed`");
    expect(md).toContain("**Suggested fix** (not executed");
    expect(md).toMatch(/\| rules \| not called \| 0 \/ 0 \| \$0\.0000 \|/);
    expect(t.created).toEqual([]);
    expect(t.contexts).toEqual(["docker-desktop"]);
  });

  it("prints a schema-valid JSON report with --json or --format json", async () => {
    for (const flags of [["--json"], ["--format", "json"]]) {
      const t = triageIO("bad-rollout");
      expect(await main([t.label, ...flags], t.value)).toBe(0);
      const r = ReportSchema.parse(JSON.parse(t.out.join("\n")));
      expect(r.target).toMatchObject({ kind: "deployment", name: "checkout" });
      expect(r.finding?.rootCause).toBe("bad-rollout");
    }
  });

  it("escalates an ambiguous case to the configured provider", async () => {
    const t = triageIO("probe-config-mixed", [calls(toolUse("submit_finding", finding()))], { KUBETRIAGE_LLM_MODEL: "claude-haiku-5-5" });
    expect(await main([t.label, "--json"], t.value)).toBe(0);
    const r = ReportSchema.parse(JSON.parse(t.out.join("\n")));
    expect(r.path).toBe("llm");
    expect(r.finding?.rootCause).toBe("config-error-causes-probe-failure");
    expect(t.created).toEqual(["claude-haiku-5-5"]);
  });

  it.each([
    ["the --simulate-llm-outage flag", ["--simulate-llm-outage"], {}],
    ["KUBETRIAGE_SIMULATE_LLM_OUTAGE=1", [], { KUBETRIAGE_SIMULATE_LLM_OUTAGE: "1" }],
  ])("simulated LLM outage (%s) returns the rules-only report", async (_name, flags, env) => {
    const t = triageIO("probe-config-mixed", [], env);
    const argv = [t.label, "--json", ...flags];
    expect(await main(argv, t.value)).toBe(0);
    const r = ReportSchema.parse(JSON.parse(t.out.join("\n")));
    expect(r.path).toBe("fallback");
    expect(r.flags).toContain("llm_unavailable");
    expect(r.finding?.rootCause).toBe("liveness-restart");
    expect(r.usage.costUsd).toBe(0);
    expect(t.created).toEqual([]);
    expect(t.provider.requests).toHaveLength(0);
  });

  it("--no-llm never calls the LLM", async () => {
    const t = triageIO("probe-config-mixed");
    expect(await main([t.label, "--json", "--no-llm"], t.value)).toBe(0);
    const r = ReportSchema.parse(JSON.parse(t.out.join("\n")));
    expect(r.path).toBe("rules");
    expect(r.flags).toEqual(["ambiguous"]);
    expect(t.created).toEqual([]);
  });

  it("--threshold lowers the bar for a rules answer", async () => {
    const t = triageIO("probe-config-mixed");
    expect(await main([t.label, "--json", "--threshold", "0.5"], t.value)).toBe(0);
    const r = ReportSchema.parse(JSON.parse(t.out.join("\n")));
    expect(r.path).toBe("rules");
    expect(r.threshold).toBe(0.5);
    expect(t.created).toEqual([]);
  });

  it.each([
    [["kt-01/x", "--format", "html"], "--format must be markdown or json"],
    [["kt-01/x", "--threshold", "2"], "--threshold must be a number between 0 and 1"],
    [["kt-01/x", "--threshold", ""], "--threshold must be a number between 0 and 1"],
    [["kt-01/x", "--timeout", "0"], "--timeout must be a positive integer"],
    [["kt-01/x", "kt-01/y"], "usage:"],
    [["not-a-target"], "invalid target"],
  ])("rejects %j", async (argv, message) => {
    const t = triageIO("oom-killed");
    expect(await main(argv, t.value)).toBe(2);
    expect(t.err.join("\n")).toContain(message);
  });

  it("rejects invalid configuration with exit 2", async () => {
    const t = triageIO("oom-killed", [], { KUBETRIAGE_LLM_PROVIDER: "openai" });
    expect(await main([t.label], t.value)).toBe(2);
    expect(t.err.join("\n")).toContain("invalid configuration");
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});
