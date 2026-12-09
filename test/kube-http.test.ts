/**
 * End-to-end test of the real client-node wiring (createClusterReader, K8sLogSource, withSignal)
 * against a local HTTP server that answers like the Kubernetes API. No cluster needed. It checks
 * what the CLAUDE.md asks us not to guess about: the exact requests client-node sends, that a real
 * 403 becomes missing-permission evidence, that timestamps arrive as Dates, and that the deadline
 * really closes the hung connection.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { KubeConfig } from "@kubernetes/client-node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { collect } from "../src/collector/index.js";
import { createClusterReader } from "../src/collector/kube.js";
import type { EvidenceOf } from "../src/types.js";

const NS = "kt-http";
const POD = "web-6c8f7b9d4-x2kq9";

interface Req {
  method: string;
  path: string;
  query: Record<string, string>;
}

let server: Server;
let base = "";
let requests: Req[] = [];
let forbidden = new Set<string>();
let hangPaths = new Set<string>();
let hungClosed: Promise<void> = Promise.resolve();
let markHungClosed: () => void = () => undefined;

const json = (res: ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const status = (code: number, reason: string, message: string) => ({ kind: "Status", apiVersion: "v1", status: "Failure", reason, message, code });
const list = (kind: string, items: unknown[]) => ({ kind, apiVersion: "v1", metadata: {}, items });

const owner = (kind: string, name: string, uid: string) => [{ apiVersion: "apps/v1", kind, name, uid, controller: true }];

const pod = {
  kind: "Pod",
  apiVersion: "v1",
  metadata: { name: POD, namespace: NS, uid: "pod-uid", labels: { app: "web" }, ownerReferences: owner("ReplicaSet", "web-6c8f7b9d4", "rs-uid"), creationTimestamp: "2026-12-09T15:00:00Z" },
  spec: {
    nodeName: "node-1",
    containers: [
      {
        name: "web",
        image: "nginx:1.27.3-alpine",
        env: [{ name: "APP_MODE", valueFrom: { configMapKeyRef: { name: "web-config", key: "APP_MODE" } } }],
        readinessProbe: { httpGet: { path: "/", port: 8080 }, periodSeconds: 5 },
      },
    ],
  },
  status: {
    phase: "Running",
    startTime: "2026-12-09T15:00:01Z",
    conditions: [{ type: "Ready", status: "False", reason: "ContainersNotReady" }],
    containerStatuses: [
      {
        name: "web",
        image: "nginx:1.27.3-alpine",
        imageID: "",
        ready: false,
        restartCount: 2,
        state: { running: { startedAt: "2026-12-09T15:05:00Z" } },
        lastState: { terminated: { reason: "Error", exitCode: 1, startedAt: "2026-12-09T15:04:00Z", finishedAt: "2026-12-09T15:04:30Z" } },
      },
    ],
  },
};

const rs = {
  kind: "ReplicaSet",
  apiVersion: "apps/v1",
  metadata: { name: "web-6c8f7b9d4", namespace: NS, uid: "rs-uid", labels: { app: "web" }, annotations: { "deployment.kubernetes.io/revision": "3" }, ownerReferences: owner("Deployment", "web", "dep-uid") },
  spec: { selector: { matchLabels: { app: "web" } }, template: { spec: { containers: [{ name: "web", image: "nginx:1.27.3-alpine" }] } } },
  status: { replicas: 1, readyReplicas: 0, availableReplicas: 0 },
};

const deployment = {
  kind: "Deployment",
  apiVersion: "apps/v1",
  metadata: { name: "web", namespace: NS, uid: "dep-uid", annotations: { "deployment.kubernetes.io/revision": "3" } },
  spec: { replicas: 1, selector: { matchLabels: { app: "web" } }, template: { spec: { containers: [{ name: "web", image: "nginx:1.27.3-alpine" }] } } },
  status: { replicas: 1, updatedReplicas: 1, readyReplicas: 0, availableReplicas: 0, unavailableReplicas: 1 },
};

const routes: Record<string, (q: Record<string, string>, res: ServerResponse) => void> = {
  [`/api/v1/namespaces/${NS}/pods/${POD}`]: (_q, res) => json(res, 200, pod),
  [`/api/v1/namespaces/${NS}/pods`]: (_q, res) => json(res, 200, list("PodList", [pod])),
  [`/api/v1/namespaces/${NS}/pods/${POD}/log`]: (q, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(q.previous === "true" ? "listening on :80\nfatal: config invalid\n" : "listening on :80\n");
  },
  [`/api/v1/namespaces/${NS}/events`]: (q, res) =>
    json(
      res,
      200,
      list(
        "EventList",
        q.fieldSelector?.includes(`involvedObject.name=${POD}`)
          ? [
              {
                metadata: { name: `${POD}.1`, namespace: NS, uid: "ev-1" },
                involvedObject: { kind: "Pod", name: POD, namespace: NS },
                reason: "Unhealthy",
                message: 'Readiness probe failed: Get "http://10.1.0.12:8080/": connect: connection refused',
                type: "Warning",
                count: 9,
                lastTimestamp: "2026-12-09T15:06:00Z",
              },
            ]
          : [],
      ),
    ),
  [`/apis/apps/v1/namespaces/${NS}/replicasets/web-6c8f7b9d4`]: (_q, res) => json(res, 200, rs),
  [`/apis/apps/v1/namespaces/${NS}/replicasets`]: (_q, res) => json(res, 200, list("ReplicaSetList", [rs])),
  [`/apis/apps/v1/namespaces/${NS}/deployments/web`]: (_q, res) => json(res, 200, deployment),
  ["/api/v1/nodes/node-1"]: (_q, res) =>
    json(res, 200, { kind: "Node", apiVersion: "v1", metadata: { name: "node-1" }, spec: {}, status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu: "4", memory: "8Gi" } } }),
  [`/api/v1/namespaces/${NS}/resourcequotas`]: (_q, res) => json(res, 200, list("ResourceQuotaList", [])),
  [`/api/v1/namespaces/${NS}/configmaps/web-config`]: (_q, res) =>
    json(res, 200, { kind: "ConfigMap", apiVersion: "v1", metadata: { name: "web-config", namespace: NS }, data: { APP_MODE: "production" } }),
};

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", base);
  requests.push({ method: req.method ?? "", path: url.pathname, query: Object.fromEntries(url.searchParams) });
  if (hangPaths.has(url.pathname)) {
    // Never answer. Resolve once the client gives up and closes the connection.
    res.on("close", () => markHungClosed());
    return;
  }
  if (forbidden.has(url.pathname)) {
    json(res, 403, status(403, "Forbidden", `configmaps "web-config" is forbidden: User "system:serviceaccount:kubetriage:kubetriage" cannot get resource "configmaps" in API group "" in the namespace "${NS}"`));
    return;
  }
  const route = routes[url.pathname];
  if (!route) {
    json(res, 404, status(404, "NotFound", `${url.pathname} not found`));
    return;
  }
  route(Object.fromEntries(url.searchParams), res);
}

function reader() {
  const kc = new KubeConfig();
  kc.loadFromOptions({
    clusters: [{ name: "fake", server: base, skipTLSVerify: true }],
    users: [{ name: "fake", token: "fake-token-for-tests" }],
    contexts: [{ name: "fake", cluster: "fake", user: "fake" }],
    currentContext: "fake",
  });
  return createClusterReader(kc);
}

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  forbidden = new Set();
  hangPaths = new Set();
  hungClosed = new Promise<void>((resolve) => {
    markHungClosed = resolve;
  });
});

describe("createClusterReader + K8sLogSource against an HTTP API", () => {
  it("collects a pod end to end with GET requests only", async () => {
    const b = await collect({ kind: "pod", namespace: NS, name: POD }, reader());
    expect(requests.length).toBeGreaterThan(5);
    expect(new Set(requests.map((r) => r.method))).toEqual(new Set(["GET"]));
    expect(b.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([
        `ev:pod:${POD}`,
        `ev:container:${POD}/web`,
        `ev:log:${POD}/web:current`,
        `ev:log:${POD}/web:previous`,
        "ev:event:1",
        "ev:replicaset:web-6c8f7b9d4",
        "ev:deployment:web",
        "ev:node:node-1",
        "ev:ref:configmap:web-config",
        "ev:configmap:web-config",
      ]),
    );
    expect(b.items.filter((i) => i.kind === "collection-error")).toEqual([]);
  });

  it("asks for the capped log tail of the right container and instance", async () => {
    await collect({ kind: "pod", namespace: NS, name: POD }, reader());
    const logs = requests.filter((r) => r.path.endsWith("/log")).map((r) => r.query);
    expect(logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ container: "web", previous: "true", tailLines: "200", limitBytes: "32768" }),
        expect.objectContaining({ container: "web", previous: "false", tailLines: "200", limitBytes: "32768" }),
      ]),
    );
  });

  it("sends the event field selector and list limits", async () => {
    await collect({ kind: "pod", namespace: NS, name: POD }, reader());
    const events = requests.filter((r) => r.path.endsWith("/events")).map((r) => r.query);
    expect(events).toContainEqual(expect.objectContaining({ fieldSelector: `involvedObject.kind=Pod,involvedObject.name=${POD}`, limit: "200" }));
  });

  it("deserialises timestamps to ISO strings in evidence", async () => {
    const b = await collect({ kind: "pod", namespace: NS, name: POD }, reader());
    const ctr = b.items.find((i): i is EvidenceOf<"container"> => i.kind === "container");
    expect(ctr?.data.lastState).toMatchObject({ kind: "terminated", exitCode: 1, finishedAt: "2026-12-09T15:04:30.000Z" });
  });

  it("turns a real 403 response into missing-permission evidence", async () => {
    forbidden.add(`/api/v1/namespaces/${NS}/configmaps/web-config`);
    const b = await collect({ kind: "pod", namespace: NS, name: POD }, reader());
    const perm = b.items.find((i): i is EvidenceOf<"missing-permission"> => i.kind === "missing-permission");
    expect(perm?.data).toMatchObject({ verb: "get", resource: "configmaps", namespace: NS, name: "web-config" });
    expect(perm?.id).toBe(`ev:rbac:get:configmaps:${NS}`);
  });

  it("maps a real 404 for the target pod to not-found and falls back to the owner", async () => {
    const b = await collect({ kind: "pod", namespace: NS, name: "web-6c8f7b9d4-gone1" }, reader());
    expect(b.items.map((i) => i.id)).toEqual(expect.arrayContaining(["ev:notfound:pod:web-6c8f7b9d4-gone1", "ev:deployment:web"]));
  });

  it("aborts the hung HTTP request at the deadline and closes its connection", async () => {
    hangPaths.add(`/api/v1/namespaces/${NS}/events`);
    const started = Date.now();
    const b = await collect({ kind: "pod", namespace: NS, name: POD }, reader(), { timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(3000);
    const deadline = b.items.find((i): i is EvidenceOf<"collection-error"> => i.kind === "collection-error" && i.data.step === "deadline");
    expect(deadline?.data.message).toContain(`list events for Pod/${POD}`);
    // The server sees the client close the socket: the request was cancelled, not just abandoned.
    await expect(Promise.race([hungClosed.then(() => "closed"), new Promise((r) => setTimeout(() => r("still open"), 2000))])).resolves.toBe("closed");
  });
});
