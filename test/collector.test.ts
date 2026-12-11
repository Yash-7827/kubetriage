import { describe, expect, it } from "vitest";
import { capLog, collect } from "../src/collector/index.js";
import { LOG_LIMIT_BYTES, LOG_TAIL_LINES } from "../src/logsource/types.js";
import { redactBundle } from "../src/redact/index.js";
import type { EvidenceBundle, EvidenceItem, EvidenceKind, EvidenceOf } from "../src/types.js";
import { at, deployment, event, FakeCluster, node, NS, pod, replicaSet } from "./helpers/fake-cluster.js";

const fixedNow = () => new Date("2026-12-09T16:00:00Z");
const ofKind = <K extends EvidenceKind>(b: EvidenceBundle, kind: K) => b.items.filter((i): i is EvidenceOf<K> => i.kind === kind);
const byId = (b: EvidenceBundle, id: string): EvidenceItem | undefined => b.items.find((i) => i.id === id);

function run(c: FakeCluster, target: string, opts: { timeoutMs?: number } = {}) {
  const [namespace, ...rest] = target.split("/");
  const t =
    rest.length === 2
      ? { kind: "deployment" as const, namespace: namespace ?? "", name: rest[1] ?? "" }
      : { kind: "pod" as const, namespace: namespace ?? "", name: rest[0] ?? "" };
  return collect(t, { reader: c, logs: c }, { now: fixedNow, ...opts });
}

/** Scenario 01 shape: OOMKilled, restarting. */
function oomCluster(): FakeCluster {
  const c = new FakeCluster();
  c.deployments.push(deployment("report-worker", { revision: 1 }));
  c.replicaSets.push(replicaSet("report-worker", "7d9f8c6b5", { revision: 1 }));
  c.pods.push(
    pod(
      "report-worker",
      "7d9f8c6b5",
      "x2kq9",
      {
        nodeName: "desktop-control-plane",
        containers: [{ name: "worker", image: "busybox:1.36.1", resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "32Mi" } } }],
      },
      {
        phase: "Running",
        conditions: [{ type: "Ready", status: "False", reason: "ContainersNotReady" }],
        containerStatuses: [
          {
            name: "worker",
            image: "busybox:1.36.1",
            imageID: "",
            ready: false,
            restartCount: 4,
            state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 1m20s restarting failed container=worker" } },
            lastState: { terminated: { reason: "OOMKilled", exitCode: 137, startedAt: at(100), finishedAt: at(103) } },
          },
        ],
      },
    ),
  );
  c.nodes.push(node("desktop-control-plane"));
  c.events.push(
    event("Pod", "report-worker-7d9f8c6b5-x2kq9", "BackOff", "Back-off restarting failed container worker", { count: 6, at: 200 }),
    event("Pod", "report-worker-7d9f8c6b5-x2kq9", "Pulled", "Container image already present", { type: "Normal", at: 5 }),
  );
  c.logs.set("report-worker-7d9f8c6b5-x2kq9/worker:previous", "loading report dataset into memory\n");
  return c;
}

describe("collect: pod target", () => {
  it("collects pod, containers, previous log, events, owner chain, rollout history and node", async () => {
    const b = await run(oomCluster(), `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    const ids = b.items.map((i) => i.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "ev:pod:report-worker-7d9f8c6b5-x2kq9",
        "ev:container:report-worker-7d9f8c6b5-x2kq9/worker",
        "ev:log:report-worker-7d9f8c6b5-x2kq9/worker:previous",
        "ev:replicaset:report-worker-7d9f8c6b5",
        "ev:deployment:report-worker",
        "ev:node:desktop-control-plane",
        "ev:event:1",
        "ev:event:2",
      ]),
    );
    const ctr = byId(b, "ev:container:report-worker-7d9f8c6b5-x2kq9/worker");
    expect(ctr?.kind === "container" && ctr.data.lastState).toMatchObject({ kind: "terminated", reason: "OOMKilled", exitCode: 137 });
    expect(ctr?.kind === "container" && ctr.data.limits).toEqual({ memory: "32Mi" });
    expect(ctr?.summary).toContain("OOMKilled");
    expect(b.redaction.applied).toBe(false);
  });

  it("does not ask for the current log of a container that is waiting (it would answer 400)", async () => {
    const c = oomCluster();
    await run(c, `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    const logCalls = c.calls.filter((x) => x.method === "tail").map((x) => x.args[0] as { previous: boolean });
    expect(logCalls).toEqual([expect.objectContaining({ previous: true })]);
  });

  it("asks the API for the capped tail (200 lines / 32 KB)", async () => {
    const c = oomCluster();
    await run(c, `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    expect(c.calls.find((x) => x.method === "tail")?.args[0]).toMatchObject({ tailLines: 200, limitBytes: 32 * 1024 });
  });

  it("numbers events oldest first, so ids are stable across runs", async () => {
    const a = await run(oomCluster(), `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    const b = await run(oomCluster(), `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    const ev1 = byId(a, "ev:event:1");
    expect(ev1?.kind === "event" && ev1.data.reason).toBe("Pulled");
    expect(a.items.map((i) => i.id)).toEqual(b.items.map((i) => i.id));
  });

  it("falls back to the owner Deployment and events when the pod is gone (SOW §8)", async () => {
    const c = oomCluster();
    c.pods = [];
    const b = await run(c, `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    expect(byId(b, "ev:notfound:pod:report-worker-7d9f8c6b5-x2kq9")).toBeDefined();
    expect(byId(b, "ev:replicaset:report-worker-7d9f8c6b5")).toBeDefined();
    expect(byId(b, "ev:deployment:report-worker")).toBeDefined();
    expect(ofKind(b, "event").length).toBeGreaterThan(0);
  });

  it("lists nodes for an unscheduled pod (scenario 08/09 shape)", async () => {
    const c = new FakeCluster();
    c.deployments.push(deployment("gpu-inference", { revision: 1 }));
    c.replicaSets.push(replicaSet("gpu-inference", "5c9b7d", { revision: 1 }));
    c.pods.push(
      pod("gpu-inference", "5c9b7d", "q8w2e", { nodeSelector: { "kubetriage.io/pool": "gpu" } }, {
        phase: "Pending",
        conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/1 nodes are available: 1 node(s) didn't match Pod's node affinity/selector." }],
      }),
    );
    c.nodes.push(node("desktop-control-plane", { taints: [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] }));
    c.events.push(event("Pod", "gpu-inference-5c9b7d-q8w2e", "FailedScheduling", "0/1 nodes are available: 1 node(s) didn't match Pod's node affinity/selector."));
    const b = await run(c, `${NS}/gpu-inference-5c9b7d-q8w2e`);
    const p = byId(b, "ev:pod:gpu-inference-5c9b7d-q8w2e");
    expect(p?.kind === "pod" && p.data.nodeSelector).toEqual({ "kubetriage.io/pool": "gpu" });
    const n = byId(b, "ev:node:desktop-control-plane");
    expect(n?.kind === "node" && n.data.taints).toEqual(["node-role.kubernetes.io/control-plane:NoSchedule"]);
    expect(c.calls.some((x) => x.method === "listNodes")).toBe(true);
  });
});

describe("collect: Secret and ConfigMap references", () => {
  function refCluster(): FakeCluster {
    const c = new FakeCluster();
    c.pods.push(
      pod(
        "catalog",
        "abc12",
        "zz9yy",
        {
          containers: [
            {
              name: "catalog",
              image: "busybox:1.36.1",
              env: [
                { name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "db-credentials", key: "password" } } },
                { name: "APP_MODE", valueFrom: { configMapKeyRef: { name: "app-config", key: "APP_MODE" } } },
                { name: "LOG_LEVEL", valueFrom: { configMapKeyRef: { name: "app-config", key: "LOG_LEVEL" } } },
              ],
            },
          ],
          volumes: [{ name: "extra", configMap: { name: "not-there" } }],
        },
        {
          phase: "Pending",
          containerStatuses: [
            {
              name: "catalog",
              image: "busybox:1.36.1",
              imageID: "",
              ready: false,
              restartCount: 0,
              state: { waiting: { reason: "CreateContainerConfigError", message: "couldn't find key LOG_LEVEL in ConfigMap kt-test/app-config" } },
            },
          ],
        },
      ),
    );
    c.configMaps.push({ metadata: { name: "app-config", namespace: NS }, data: { APP_MODE: "production", log_level: "info" } });
    return c;
  }

  it("records referenced Secrets by name only and never calls a Secret API", async () => {
    const c = refCluster();
    const b = await run(c, `${NS}/catalog-abc12-zz9yy`);
    const ref = byId(b, "ev:ref:secret:db-credentials");
    expect(ref?.kind === "reference" && ref.data).toMatchObject({ refKind: "Secret", name: "db-credentials", exists: null });
    expect(c.calls.map((x) => x.method).filter((m) => /secret/i.test(m))).toEqual([]);
  });

  it("checks ConfigMaps exist and which referenced keys are missing", async () => {
    const b = await run(refCluster(), `${NS}/catalog-abc12-zz9yy`);
    const cm = byId(b, "ev:ref:configmap:app-config");
    expect(cm?.kind === "reference" && cm.data).toMatchObject({ exists: true, missingKeys: ["LOG_LEVEL"] });
    expect(cm?.summary).toContain("lacks LOG_LEVEL");
    const gone = byId(b, "ev:ref:configmap:not-there");
    expect(gone?.kind === "reference" && gone.data.exists).toBe(false);
    expect(byId(b, "ev:configmap:app-config")).toBeDefined();
  });
});

describe("collect: deployment target and rollout history (scenario 10 shape)", () => {
  function rolloutCluster(): FakeCluster {
    const c = new FakeCluster();
    c.deployments.push(deployment("checkout", { revision: 2, changeCause: "v2.0.0 config format migration", ready: 1, unavailable: 1 }));
    c.replicaSets.push(
      replicaSet("checkout", "old111", { revision: 1, ready: 1, changeCause: "v1.9.0 initial release" }),
      replicaSet("checkout", "new222", { revision: 2, ready: 0, changeCause: "v2.0.0 config format migration" }),
      // Same labels but owned by something else: must be ignored.
      { ...replicaSet("checkout", "stray9", { revision: 7 }), metadata: { ...replicaSet("checkout", "stray9", { revision: 7 }).metadata, ownerReferences: [] } },
    );
    const running = { phase: "Running", conditions: [{ type: "Ready", status: "True" }], containerStatuses: [{ name: "app", image: "nginx:1.27.3-alpine", imageID: "", ready: true, restartCount: 0, state: { running: { startedAt: at(1) } } }] };
    const crashing = {
      phase: "Running",
      conditions: [{ type: "Ready", status: "False" }],
      containerStatuses: [
        {
          name: "app",
          image: "nginx:1.27.3-alpine",
          imageID: "",
          ready: false,
          restartCount: 5,
          state: { waiting: { reason: "CrashLoopBackOff" } },
          lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: at(300) } },
        },
      ],
    };
    c.pods.push(pod("checkout", "old111", "aaaaa", {}, running), pod("checkout", "new222", "bbbbb", {}, crashing));
    c.logs.set("checkout-old111-aaaaa/app:current", "listening on :80\n");
    c.logs.set("checkout-new222-bbbbb/app:previous", 'invalid config: unknown field "listen_port" (did you mean "port"?)\n');
    c.events.push(event("ReplicaSet", "checkout-new222", "SuccessfulCreate", "Created pod: checkout-new222-bbbbb", { type: "Normal", at: 50 }));
    return c;
  }

  it("collects both revisions with change-cause, ignores unowned ReplicaSets, and puts the failing pod first", async () => {
    const b = await run(rolloutCluster(), `${NS}/deployment/checkout`);
    const rs = ofKind(b, "replicaset").map((r) => [r.data.name, r.data.revision, r.data.changeCause]);
    expect(rs).toEqual(
      expect.arrayContaining([
        ["checkout-old111", 1, "v1.9.0 initial release"],
        ["checkout-new222", 2, "v2.0.0 config format migration"],
      ]),
    );
    expect(rs.find((r) => r[0] === "checkout-stray9")).toBeUndefined();
    expect(ofKind(b, "pod").map((p) => p.data.name)).toEqual(["checkout-new222-bbbbb", "checkout-old111-aaaaa"]);
    const log = byId(b, "ev:log:checkout-new222-bbbbb/app:previous");
    expect(log?.kind === "log" && log.data.text).toContain("listen_port");
  });

  it("caps the number of pods examined", async () => {
    const b = await collect({ kind: "deployment", namespace: NS, name: "checkout" }, { reader: rolloutCluster(), logs: rolloutCluster() }, { now: fixedNow, maxPods: 1 });
    expect(ofKind(b, "pod").map((p) => p.data.name)).toEqual(["checkout-new222-bbbbb"]);
  });

  it("reports a missing Deployment as not-found evidence", async () => {
    const b = await run(new FakeCluster(), `${NS}/deployment/nope`);
    expect(b.items.map((i) => i.id)).toContain("ev:notfound:deployment:nope");
  });
});

describe("collect: errors become evidence, never exceptions", () => {
  it("turns 403s into missing-permission items naming verb and resource", async () => {
    const c = oomCluster();
    c.failures.set("listEvents", 403);
    c.failures.set("tail", 403);
    c.failures.set("getNode", 403);
    const b = await run(c, `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    const perms = ofKind(b, "missing-permission").map((p) => [p.data.verb, p.data.resource, p.data.namespace]);
    expect(perms).toEqual(
      expect.arrayContaining([
        ["list", "events", NS],
        ["get", "pods/log", NS],
        ["get", "nodes", undefined],
      ]),
    );
    // One item per verb/resource/namespace, even though events were listed several times.
    expect(perms.filter((p) => p[1] === "events")).toHaveLength(1);
    // The rest of the evidence is still there.
    expect(byId(b, "ev:pod:report-worker-7d9f8c6b5-x2kq9")).toBeDefined();
  });

  it("still returns a bundle when even the pod read is forbidden", async () => {
    const c = oomCluster();
    c.failures.set("getPod", 403);
    const b = await run(c, `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    expect(ofKind(b, "missing-permission").map((p) => p.id)).toContain(`ev:rbac:get:pods:${NS}`);
    expect(ofKind(b, "event").length).toBeGreaterThan(0);
  });

  it("records other API failures as collection-error items", async () => {
    const c = oomCluster();
    c.failures.set("listResourceQuotas", 500);
    const b = await run(c, `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    const errs = ofKind(b, "collection-error");
    expect(errs).toHaveLength(1);
    expect(errs[0]?.data).toMatchObject({ step: "list resourcequotas", status: 500 });
  });

  it("stops at the deadline (FR-2) and says which steps were skipped", async () => {
    const c = oomCluster();
    c.failures.set("listEvents", "hang");
    const b = await collect({ kind: "pod", namespace: NS, name: "report-worker-7d9f8c6b5-x2kq9" }, { reader: c, logs: c }, { timeoutMs: 50 });
    const deadline = ofKind(b, "collection-error").find((e) => e.data.step === "deadline");
    expect(deadline?.data.message).toContain("list events for Pod/report-worker-7d9f8c6b5-x2kq9");
    expect(byId(b, "ev:pod:report-worker-7d9f8c6b5-x2kq9")).toBeDefined();
  });
});

describe("capLog", () => {
  it("keeps the newest 200 lines", () => {
    const raw = Array.from({ length: 250 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const r = capLog(raw);
    expect(r.lineCount).toBe(LOG_TAIL_LINES);
    expect(r.text.split("\n")[0]).toBe("line 50");
    expect(r.truncated).toBe(true);
  });

  it("keeps the newest 32 KB", () => {
    const raw = Array.from({ length: 150 }, (_, i) => `${i}:${"x".repeat(400)}`).join("\n");
    const r = capLog(raw);
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(LOG_LIMIT_BYTES);
    expect(r.text.endsWith(`149:${"x".repeat(400)}`)).toBe(true);
    expect(r.truncated).toBe(true);
  });

  it("leaves short logs alone", () => {
    expect(capLog("a\nb\n")).toEqual({ text: "a\nb", lineCount: 2, truncated: false });
    expect(capLog("")).toEqual({ text: "", lineCount: 0, truncated: false });
  });
});

describe("collected bundles survive redaction", () => {
  it("a full bundle redacts cleanly and keeps every id", async () => {
    const raw = await run(oomCluster(), `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    const red = redactBundle(raw);
    expect(red.items.map((i) => i.id)).toEqual(raw.items.map((i) => i.id));
    expect(red.redaction).toEqual({ applied: true, counts: {} });
  });
});

describe("collect: branches the first review found untested", () => {
  const status = (name: string, state: object, extra: object = {}) => ({ name, image: "busybox:1.36.1", imageID: "", ready: false, restartCount: 0, state, ...extra });

  it("records every kind of Secret/ConfigMap reference: envFrom, volumes, projected, imagePullSecrets, volume items", async () => {
    const c = new FakeCluster();
    c.pods.push(
      pod(
        "app",
        "h1",
        "p1",
        {
          containers: [{ name: "app", image: "busybox:1.36.1", envFrom: [{ secretRef: { name: "env-secret" } }, { configMapRef: { name: "env-config", optional: true } }] }],
          volumes: [
            { name: "tls", secret: { secretName: "tls-cert" } },
            { name: "conf", configMap: { name: "nginx-conf", items: [{ key: "default.conf", path: "default.conf" }] } },
            { name: "proj", projected: { sources: [{ secret: { name: "proj-secret" } }, { configMap: { name: "proj-config" } }] } },
          ],
          imagePullSecrets: [{ name: "regcred" }],
        },
        { phase: "Pending" },
      ),
    );
    c.configMaps.push({ metadata: { name: "nginx-conf", namespace: NS }, data: { "other.conf": "x" } });
    const b = await run(c, `${NS}/app-h1-p1`);
    const refs = Object.fromEntries(ofKind(b, "reference").map((r) => [r.id, r.data]));
    expect(Object.keys(refs).sort()).toEqual(
      [
        "ev:ref:configmap:env-config",
        "ev:ref:configmap:nginx-conf",
        "ev:ref:configmap:proj-config",
        "ev:ref:secret:env-secret",
        "ev:ref:secret:proj-secret",
        "ev:ref:secret:regcred",
        "ev:ref:secret:tls-cert",
      ].sort(),
    );
    expect(refs["ev:ref:secret:env-secret"]?.usedBy).toEqual([{ container: "app", via: "envFrom", optional: false }]);
    expect(refs["ev:ref:configmap:env-config"]?.usedBy).toEqual([{ container: "app", via: "envFrom", optional: true }]);
    expect(refs["ev:ref:secret:regcred"]?.usedBy).toEqual([{ via: "imagePullSecret", optional: false }]);
    // Volume items name keys; one that is absent is reported.
    expect(refs["ev:ref:configmap:nginx-conf"]).toMatchObject({ exists: true, missingKeys: ["default.conf"] });
    // Secrets are never looked up.
    for (const id of ["ev:ref:secret:env-secret", "ev:ref:secret:tls-cert", "ev:ref:secret:proj-secret", "ev:ref:secret:regcred"]) expect(refs[id]?.exists).toBeNull();
  });

  it("ignores the cluster CA ConfigMap Kubernetes mounts into every pod, and does not read it", async () => {
    const c = new FakeCluster();
    // pod() adds the kube-api-access-* projected volume, as the API server does.
    c.pods.push(pod("app", "h1", "p1", {}, { phase: "Running" }));
    c.configMaps.push({ metadata: { name: "kube-root-ca.crt", namespace: NS }, data: { "ca.crt": "-----BEGIN CERTIFICATE-----" } });
    const b = await run(c, `${NS}/app-h1-p1`);
    expect(ofKind(b, "reference")).toEqual([]);
    expect(ofKind(b, "configmap")).toEqual([]);
    expect(c.calls.filter((x) => x.method === "getConfigMap")).toEqual([]);
  });

  it("still records kube-root-ca.crt when the pod mounts it through a volume of its own", async () => {
    const c = new FakeCluster();
    c.pods.push(
      pod("app", "h1", "p1", { volumes: [{ name: "ca", projected: { sources: [{ configMap: { name: "kube-root-ca.crt" } }] } }] }, { phase: "Running" }),
    );
    const b = await run(c, `${NS}/app-h1-p1`);
    expect(ofKind(b, "reference").map((r) => r.id)).toEqual(["ev:ref:configmap:kube-root-ca.crt"]);
  });

  it("caps ConfigMap values at 4 KB and keys at 30, lists what was cut, and summarises binaryData", async () => {
    const c = new FakeCluster();
    const data: Record<string, string> = { big: "x".repeat(5000) };
    for (let i = 0; i < 35; i++) data[`k${String(i).padStart(2, "0")}`] = "v";
    c.configMaps.push({ metadata: { name: "huge", namespace: NS }, data, binaryData: { "blob.bin": "QUJD" } });
    c.pods.push(pod("app", "h1", "p1", { volumes: [{ name: "v", configMap: { name: "huge" } }] }, { phase: "Pending" }));
    const b = await run(c, `${NS}/app-h1-p1`);
    const cm = byId(b, "ev:configmap:huge");
    if (cm?.kind !== "configmap") throw new Error("configmap evidence missing");
    expect(Object.keys(cm.data.data)).toHaveLength(30);
    expect(cm.data.data.big).toHaveLength(4096);
    expect(cm.data.data["blob.bin"]).toBe("<binary, 4 base64 chars>");
    // 37 keys sorted: big, blob.bin, k00..k34 -> k28..k34 are past the cap.
    expect(cm.data.truncatedKeys).toEqual(["big", "k28", "k29", "k30", "k31", "k32", "k33", "k34"]);
  });

  it("reads at most 5 ConfigMaps; the rest are recorded with exists=null", async () => {
    const c = new FakeCluster();
    const names = ["cm1", "cm2", "cm3", "cm4", "cm5", "cm6"];
    c.pods.push(pod("app", "h1", "p1", { volumes: names.map((n) => ({ name: n, configMap: { name: n } })) }, { phase: "Pending" }));
    for (const n of names) c.configMaps.push({ metadata: { name: n, namespace: NS }, data: {} });
    const b = await run(c, `${NS}/app-h1-p1`);
    expect(c.calls.filter((x) => x.method === "getConfigMap")).toHaveLength(5);
    const cm6 = byId(b, "ev:ref:configmap:cm6");
    expect(cm6?.kind === "reference" && cm6.data.exists).toBeNull();
  });

  it("skips logs of init containers that completed, reads logs of a failed one", async () => {
    const c = new FakeCluster();
    c.pods.push(
      pod(
        "app",
        "h1",
        "p1",
        { initContainers: [{ name: "migrate", image: "busybox:1.36.1" }, { name: "wait-db", image: "busybox:1.36.1" }] },
        {
          phase: "Pending",
          initContainerStatuses: [
            status("migrate", { terminated: { exitCode: 0, reason: "Completed" } }),
            status("wait-db", { terminated: { exitCode: 1, reason: "Error" } }),
          ],
          containerStatuses: [status("app", { waiting: { reason: "PodInitializing" } })],
        },
      ),
    );
    c.logs.set("app-h1-p1/wait-db:current", "db not reachable\n");
    const b = await run(c, `${NS}/app-h1-p1`);
    const tailed = c.calls.filter((x) => x.method === "tail").map((x) => (x.args[0] as { container: string }).container);
    expect(tailed).toEqual(["wait-db"]);
    const init = byId(b, "ev:container:app-h1-p1/migrate");
    expect(init?.kind === "container" && init.data.init).toBe(true);
  });

  it("records references from the pod template when a Deployment has no pods", async () => {
    const c = new FakeCluster();
    const d = deployment("api", { revision: 1 });
    const tmpl = d.spec?.template.spec;
    if (tmpl?.containers[0]) tmpl.containers[0].env = [{ name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "db-credentials", key: "password" } } }];
    c.deployments.push(d);
    const b = await run(c, `${NS}/deployment/api`);
    expect(ofKind(b, "pod")).toEqual([]);
    expect(byId(b, "ev:ref:secret:db-credentials")).toBeDefined();
  });

  it("keeps only the newest 100 events, numbered oldest first", async () => {
    const c = oomCluster();
    c.events = [];
    for (let i = 0; i < 120; i++) c.events.push(event("Pod", "report-worker-7d9f8c6b5-x2kq9", "BackOff", `event ${i}`, { at: i }));
    const b = await run(c, `${NS}/report-worker-7d9f8c6b5-x2kq9`);
    const events = ofKind(b, "event");
    expect(events).toHaveLength(100);
    expect(events[0]).toMatchObject({ id: "ev:event:1", data: { message: "event 20" } });
    expect(events[99]).toMatchObject({ id: "ev:event:100", data: { message: "event 119" } });
  });

  it("handles a Deployment without matchLabels: no pod or ReplicaSet listing, no crash", async () => {
    const c = new FakeCluster();
    const d = deployment("odd", { revision: 1 });
    if (d.spec) d.spec.selector = { matchExpressions: [{ key: "app", operator: "In", values: ["odd"] }] };
    c.deployments.push(d);
    const b = await run(c, `${NS}/deployment/odd`);
    expect(byId(b, "ev:deployment:odd")).toBeDefined();
    expect(c.calls.some((x) => x.method === "listPods" || x.method === "listReplicaSets")).toBe(false);
  });

  it("aborts the hung call's signal at the deadline (the request is cancelled, not abandoned)", async () => {
    const c = oomCluster();
    c.failures.set("listEvents", "hang");
    await collect({ kind: "pod", namespace: NS, name: "report-worker-7d9f8c6b5-x2kq9" }, { reader: c, logs: c }, { timeoutMs: 50 });
    const hung = c.calls.find((x) => x.method === "listEvents");
    expect(hung?.signal?.aborted).toBe(true);
    // Calls that finished in time were not aborted.
    expect(c.calls.find((x) => x.method === "getPod")?.signal?.aborted).toBe(false);
  });
});
