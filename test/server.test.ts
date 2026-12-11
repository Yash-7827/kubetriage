import { Writable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { pino } from "pino";
import { alertTarget, apiTokenFromEnv, buildServer, MAX_TARGETS_PER_WEBHOOK, parseNamespaces, ServerConfigError, type TriageFn } from "../src/server.js";
import type { TriageTarget } from "../src/target.js";
import { triage } from "../src/triage.js";
import { ReportSchema } from "../src/types.js";
import { CASES } from "./fixtures/cases.js";
import { calls, finding, MockProvider, toolUse } from "./helpers/mock-provider.js";

const app = buildServer({ logger: false, triage: () => Promise.reject(new Error("not used")), apiToken: undefined });
afterAll(() => app.close());

describe("server", () => {
  it("GET /healthz returns ok", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("logs every request with a traceId", async () => {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
        cb();
      },
    });
    const logged = buildServer({ logger: { stream }, apiToken: undefined });
    await logged.inject({ method: "GET", url: "/healthz" });
    await logged.close();

    const requestLines = lines.filter((l) => l.msg === "incoming request" || l.msg === "request completed");
    expect(requestLines).toHaveLength(2);
    for (const line of requestLines) {
      expect(line.traceId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
      expect(line).not.toHaveProperty("reqId");
    }
  });
});

const AGENT = { maxSteps: 6, tokenBudget: 60_000, maxCostUsd: 0.05, timeoutMs: 5_000, callTimeoutMs: 4_000, maxTokensPerCall: 4096 };
const silent = pino({ level: "silent" });

/** A TriageFn running the real pipeline over the fixture case whose target matches. */
function pipeline(provider = new MockProvider([calls(toolUse("submit_finding", finding()))])): { fn: TriageFn; targets: TriageTarget[] } {
  const targets: TriageTarget[] = [];
  const fn: TriageFn = (target, opts) => {
    targets.push(target);
    const c = CASES.find((x) => x.target.namespace === target.namespace && x.target.name === target.name && x.target.kind === target.kind);
    if (!c) return Promise.reject(new Error(`no case for ${target.name}`));
    const cluster = c.cluster();
    return triage(target, { reader: cluster, logs: cluster, agent: AGENT, provider: () => provider }, { traceId: opts.traceId, logger: silent, simulateLlmOutage: opts.simulateLlmOutage });
  };
  return { fn, targets };
}

const caseTarget = (file: string) => {
  const t = CASES.find((c) => c.file === file)!.target;
  return t.kind === "deployment" ? `${t.namespace}/deployment/${t.name}` : `${t.namespace}/${t.name}`;
};

describe("POST /triage", () => {
  it("returns the JSON report, traced with the request id", async () => {
    const s = buildServer({ logger: false, triage: pipeline().fn, apiToken: undefined });
    const res = await s.inject({ method: "POST", url: "/triage", payload: { target: caseTarget("oom-killed") } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    const r = ReportSchema.parse(res.json());
    expect(r.finding?.rootCause).toBe("oom-killed");
    expect(r.traceId).toMatch(/^[0-9a-f-]{36}$/);
    // Stored for later lookup.
    const again = await s.inject({ method: "GET", url: `/reports/${r.traceId}` });
    expect(again.json()).toEqual(r);
    await s.close();
  });

  it("returns markdown on request", async () => {
    const s = buildServer({ logger: false, triage: pipeline().fn, apiToken: undefined });
    const res = await s.inject({ method: "POST", url: "/triage", payload: { target: caseTarget("bad-rollout"), format: "markdown" } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/markdown");
    expect(res.body).toContain("## Root cause: `bad-rollout`");
    await s.close();
  });

  it("escalates to the LLM, and with simulateLlmOutage returns the rules-only report", async () => {
    const provider = new MockProvider([calls(toolUse("submit_finding", finding()))]);
    const s = buildServer({ logger: false, triage: pipeline(provider).fn, apiToken: undefined });
    const target = caseTarget("probe-config-mixed");

    const down = ReportSchema.parse((await s.inject({ method: "POST", url: "/triage", payload: { target, simulateLlmOutage: true } })).json());
    expect(down.path).toBe("fallback");
    expect(down.flags).toContain("llm_unavailable");
    expect(down.finding?.rootCause).toBe("liveness-restart");
    expect(provider.requests).toHaveLength(0);

    const up = ReportSchema.parse((await s.inject({ method: "POST", url: "/triage", payload: { target } })).json());
    expect(up.path).toBe("llm");
    expect(provider.requests).toHaveLength(1);
    await s.close();
  });

  it.each([
    [{}, "target"],
    [{ target: "not-a-target" }, "invalid target"],
    [{ target: "ns/pod", format: "html" }, "format"],
    [{ target: "ns/pod", extra: true }, "extra"],
  ])("rejects %j with 400", async (payload, message) => {
    const res = await app.inject({ method: "POST", url: "/triage", payload });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "bad_request" });
    expect(res.json<{ message: string }>().message).toContain(message);
  });

  it("answers 500 with the trace id when triage throws, without leaking the error", async () => {
    const s = buildServer({ logger: false, triage: () => Promise.reject(new Error("internal detail")), apiToken: undefined });
    const res = await s.inject({ method: "POST", url: "/triage", payload: { target: "ns/pod" } });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("internal detail");
    expect(res.json()).toMatchObject({ error: "triage_failed" });
    expect(res.json<{ traceId: string }>().traceId).toMatch(/^[0-9a-f-]{36}$/);
    await s.close();
  });

  it("limits concurrent triages: 409 for a target already running, 429 when full", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fn: TriageFn = async () => {
      await gate;
      throw new Error("released");
    };
    const s = buildServer({ logger: false, triage: fn, apiToken: undefined, maxInFlight: 1 });
    const first = s.inject({ method: "POST", url: "/triage", payload: { target: "ns/a" } });
    await new Promise((r) => setImmediate(r));
    expect((await s.inject({ method: "POST", url: "/triage", payload: { target: "ns/a" } })).statusCode).toBe(409);
    expect((await s.inject({ method: "POST", url: "/triage", payload: { target: "ns/b" } })).statusCode).toBe(429);
    release();
    expect((await first).statusCode).toBe(500);
    await s.close();
  });
});

describe("POST /webhook/alertmanager", () => {
  const alert = (status: string, labels: Record<string, string>) => ({ status, labels, annotations: {}, startsAt: "2026-12-10T10:00:00Z", fingerprint: "abc" });
  const payload = (alerts: unknown[]) => ({ version: "4", groupKey: "{}:{}", status: "firing", receiver: "kubetriage", groupLabels: {}, commonLabels: {}, commonAnnotations: {}, externalURL: "http://am", alerts });

  it("accepts at once and triages each firing alert's pod or deployment in the background", async () => {
    const p = pipeline();
    const s = buildServer({ logger: false, triage: p.fn, apiToken: undefined });
    const [ns, pod] = caseTarget("oom-killed").split("/");
    const res = await s.inject({
      method: "POST",
      url: "/webhook/alertmanager",
      payload: payload([
        alert("firing", { alertname: "KubePodCrashLooping", namespace: ns!, pod: pod! }),
        alert("firing", { alertname: "KubePodCrashLooping", namespace: ns!, pod: pod! }), // duplicate target
        alert("firing", { alertname: "KubeDeploymentReplicasMismatch", namespace: "kt-12-probe-config-mixed", deployment: "checkout" }),
        alert("resolved", { alertname: "Old", namespace: ns!, pod: "gone" }),
        alert("firing", { alertname: "NodeDown", instance: "node-1" }),
      ]),
    });
    expect(res.statusCode).toBe(202);
    const body = res.json<{ accepted: Array<{ target: string; traceId: string }>; skipped: Array<{ alert: string; reason: string }> }>();
    expect(body.accepted.map((a) => a.target)).toEqual([caseTarget("oom-killed"), "kt-12-probe-config-mixed/deployment/checkout"]);
    expect(body.skipped).toEqual([
      { alert: "Old", reason: "status resolved" },
      { alert: "NodeDown", reason: "no namespace with pod or deployment label" },
    ]);

    await s.triageIdle();
    const report = await s.inject({ method: "GET", url: `/reports/${body.accepted[0]!.traceId}?format=markdown` });
    expect(report.statusCode).toBe(200);
    expect(report.body).toContain("## Root cause: `oom-killed`");
    // The deployment had no fixture: its triage failed in the background and left no report.
    expect((await s.inject({ method: "GET", url: `/reports/${body.accepted[1]!.traceId}` })).statusCode).toBe(404);
    await s.close();
  });

  it(`triages at most ${MAX_TARGETS_PER_WEBHOOK} targets per call`, async () => {
    const seen: string[] = [];
    const s = buildServer({ logger: false, triage: (t) => (seen.push(t.name), Promise.reject(new Error("stub"))), apiToken: undefined, maxInFlight: 50 });
    const alerts = Array.from({ length: MAX_TARGETS_PER_WEBHOOK + 2 }, (_, i) => alert("firing", { alertname: `A${i}`, namespace: "ns", pod: `p${i}` }));
    const body = (await s.inject({ method: "POST", url: "/webhook/alertmanager", payload: payload(alerts) })).json<{ accepted: unknown[]; skipped: unknown[] }>();
    expect(body.accepted).toHaveLength(MAX_TARGETS_PER_WEBHOOK);
    expect(body.skipped).toHaveLength(2);
    await s.triageIdle();
    expect(seen).toHaveLength(MAX_TARGETS_PER_WEBHOOK);
    await s.close();
  });

  it("rejects a payload without alerts", async () => {
    const res = await app.inject({ method: "POST", url: "/webhook/alertmanager", payload: { version: "4" } });
    expect(res.statusCode).toBe(400);
  });

  it("maps alert labels to targets", () => {
    expect(alertTarget({ status: "firing", labels: { namespace: "ns", pod: "p", deployment: "d" } })).toEqual({ kind: "pod", namespace: "ns", name: "p" });
    expect(alertTarget({ status: "firing", labels: { namespace: "ns", deployment: "d" } })).toEqual({ kind: "deployment", namespace: "ns", name: "d" });
    expect(alertTarget({ status: "firing", labels: { pod: "p" } })).toBeNull();
    expect(alertTarget({ status: "firing", labels: { namespace: "ns", pod: "Bad_Name" } })).toBeNull();
  });
});

describe("GET /reports/:traceId", () => {
  it("is 404 for an unknown trace id and 400 for a bad format", async () => {
    expect((await app.inject({ method: "GET", url: "/reports/nope" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/reports/nope?format=xml" })).statusCode).toBe(400);
  });
});

describe("API token", () => {
  const s = buildServer({ logger: false, triage: pipeline().fn, apiToken: "s3cret-token" });
  afterAll(() => s.close());

  it("is required on every route but /healthz", async () => {
    expect((await s.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    const requests = [
      { method: "POST", url: "/triage", payload: {} },
      { method: "POST", url: "/webhook/alertmanager", payload: {} },
      { method: "GET", url: "/reports/x" },
    ] as const;
    for (const req of requests) {
      expect((await s.inject(req)).statusCode, req.url).toBe(401);
      expect((await s.inject({ ...req, headers: { authorization: "Bearer wrong" } })).statusCode, req.url).toBe(401);
    }
  });

  it("lets a request with the right token through", async () => {
    const res = await s.inject({ method: "POST", url: "/triage", headers: { authorization: "Bearer s3cret-token" }, payload: { target: caseTarget("oom-killed") } });
    expect(res.statusCode).toBe(200);
  });
});

describe("fail-closed authentication", () => {
  it("refuses to start without a token unless open access is explicitly allowed", () => {
    expect(() => apiTokenFromEnv({})).toThrow(ServerConfigError);
    expect(() => apiTokenFromEnv({ KUBETRIAGE_API_TOKEN: "  " })).toThrow(/KUBETRIAGE_ALLOW_UNAUTHENTICATED/);
    expect(() => apiTokenFromEnv({ KUBETRIAGE_ALLOW_UNAUTHENTICATED: "1" })).toThrow(ServerConfigError);
    expect(apiTokenFromEnv({ KUBETRIAGE_ALLOW_UNAUTHENTICATED: "true" })).toBeUndefined();
    expect(apiTokenFromEnv({ KUBETRIAGE_API_TOKEN: "t0ken", KUBETRIAGE_ALLOW_UNAUTHENTICATED: "true" })).toBe("t0ken");
  });

  it("buildServer() itself fails closed, and rejects a bad hourly cap", () => {
    const saved = { ...process.env };
    try {
      delete process.env.KUBETRIAGE_API_TOKEN;
      delete process.env.KUBETRIAGE_ALLOW_UNAUTHENTICATED;
      expect(() => buildServer({ logger: false })).toThrow(ServerConfigError);
      process.env.KUBETRIAGE_MAX_TRIAGES_PER_HOUR = "0";
      expect(() => buildServer({ logger: false, apiToken: "t" })).toThrow(/KUBETRIAGE_MAX_TRIAGES_PER_HOUR/);
    } finally {
      process.env = saved;
    }
  });
});

describe("namespace allow-list", () => {
  it("parses a comma-separated list; empty means all namespaces", () => {
    expect(parseNamespaces(" shop , payments,")).toEqual(["shop", "payments"]);
    expect(parseNamespaces("")).toBeUndefined();
    expect(parseNamespaces(undefined)).toBeUndefined();
  });

  it("answers 403 for a namespace outside the list and never starts the triage", async () => {
    const seen: string[] = [];
    const s = buildServer({ logger: false, apiToken: undefined, namespaces: ["shop"], triage: (t) => (seen.push(t.namespace), Promise.reject(new Error("stub"))) });
    const res = await s.inject({ method: "POST", url: "/triage", payload: { target: "kube-system/coredns-x" } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: "forbidden_namespace" });
    expect((await s.inject({ method: "POST", url: "/triage", payload: { target: "shop/web-1" } })).statusCode).toBe(500);
    const hook = await s.inject({
      method: "POST",
      url: "/webhook/alertmanager",
      payload: { alerts: [{ status: "firing", labels: { alertname: "A", namespace: "kube-system", pod: "coredns-x" } }] },
    });
    expect(hook.json()).toMatchObject({ accepted: [], skipped: [{ alert: "A", reason: expect.stringMatching(/not in KUBETRIAGE_NAMESPACES/) as unknown }] });
    await s.triageIdle();
    expect(seen).toEqual(["shop"]);
    await s.close();
  });
});

describe("hourly triage cap", () => {
  it("answers 429 once the cap is reached and frees slots after an hour", async () => {
    let t = 0;
    const s = buildServer({ logger: false, apiToken: undefined, maxTriagesPerHour: 2, now: () => t, triage: () => Promise.reject(new Error("stub")) });
    const post = (name: string) => s.inject({ method: "POST", url: "/triage", payload: { target: `ns/${name}` } });
    expect((await post("a")).statusCode).toBe(500);
    expect((await post("b")).statusCode).toBe(500);
    const limited = await post("c");
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: "rate_limited" });
    expect(limited.headers["retry-after"]).toBe("3600");
    const hook = await s.inject({ method: "POST", url: "/webhook/alertmanager", payload: { alerts: [{ status: "firing", labels: { alertname: "A", namespace: "ns", pod: "d" } }] } });
    expect(hook.json()).toMatchObject({ accepted: [], skipped: [{ reason: expect.stringMatching(/last hour/) as unknown }] });
    t = 3_600_001;
    expect((await post("c")).statusCode).toBe(500);
    await s.close();
  });
});
