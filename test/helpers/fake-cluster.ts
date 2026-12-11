/**
 * In-memory ClusterReader + LogSource for collector tests. Objects are shaped like what
 * client-node v2 returns (timestamps as Date). Any method can be made to fail with an HTTP status
 * (403, 404, 500) or to hang, to exercise error handling without a cluster.
 */
import type {
  CoreV1Event,
  V1ConfigMap,
  V1Deployment,
  V1Node,
  V1Pod,
  V1ReplicaSet,
  V1ResourceQuota,
} from "@kubernetes/client-node";
import type { ClusterReader } from "../../src/collector/kube.js";
import type { LogRequest, LogSource } from "../../src/logsource/types.js";

export class HttpError extends Error {
  constructor(readonly code: number) {
    super(`HTTP-Code: ${code}\nMessage: fake error\nBody: {}`);
  }
}

type Method = keyof ClusterReader | "tail";

export class FakeCluster implements ClusterReader, LogSource {
  pods: V1Pod[] = [];
  events: CoreV1Event[] = [];
  replicaSets: V1ReplicaSet[] = [];
  deployments: V1Deployment[] = [];
  nodes: V1Node[] = [];
  quotas: V1ResourceQuota[] = [];
  configMaps: V1ConfigMap[] = [];
  /** key: `${pod}/${container}:${current|previous}` */
  logs = new Map<string, string>();
  failures = new Map<Method, number | "hang">();
  calls: Array<{ method: Method; args: unknown[]; signal: AbortSignal | undefined }> = [];

  private async run<T>(method: Method, args: unknown[], fn: () => T, signal?: AbortSignal): Promise<T> {
    this.calls.push({ method, args, signal });
    const f = this.failures.get(method);
    // A hung request ends only when the caller aborts it, like a real socket.
    if (f === "hang") {
      return new Promise<T>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    if (typeof f === "number") throw new HttpError(f);
    return fn();
  }

  private one<T extends { metadata?: { name?: string; namespace?: string } }>(list: T[], ns: string | undefined, name: string): T {
    const found = list.find((o) => o.metadata?.name === name && (ns === undefined || o.metadata?.namespace === ns));
    if (!found) throw new HttpError(404);
    return found;
  }

  private matches(labels: Record<string, string> | undefined, selector: string): boolean {
    return selector.split(",").every((kv) => {
      const [k, v] = kv.split("=");
      return k !== undefined && labels?.[k] === v;
    });
  }

  getPod(ns: string, name: string, signal?: AbortSignal) {
    return this.run("getPod", [ns, name], () => this.one(this.pods, ns, name), signal);
  }
  listPods(ns: string, sel: string, signal?: AbortSignal) {
    return this.run("listPods", [ns, sel], () => this.pods.filter((p) => p.metadata?.namespace === ns && this.matches(p.metadata?.labels, sel)), signal);
  }
  listEvents(ns: string, fieldSelector: string, signal?: AbortSignal) {
    return this.run("listEvents", [ns, fieldSelector], () => {
      const want = Object.fromEntries(fieldSelector.split(",").map((kv) => kv.split("=") as [string, string]));
      return this.events.filter(
        (e) =>
          e.metadata?.namespace === ns &&
          (want["involvedObject.kind"] === undefined || e.involvedObject.kind === want["involvedObject.kind"]) &&
          (want["involvedObject.name"] === undefined || e.involvedObject.name === want["involvedObject.name"]),
      );
    }, signal);
  }
  getReplicaSet(ns: string, name: string, signal?: AbortSignal) {
    return this.run("getReplicaSet", [ns, name], () => this.one(this.replicaSets, ns, name), signal);
  }
  listReplicaSets(ns: string, sel: string, signal?: AbortSignal) {
    return this.run(
      "listReplicaSets",
      [ns, sel],
      () => this.replicaSets.filter((r) => r.metadata?.namespace === ns && this.matches(r.metadata?.labels, sel)),
      signal,
    );
  }
  getDeployment(ns: string, name: string, signal?: AbortSignal) {
    return this.run("getDeployment", [ns, name], () => this.one(this.deployments, ns, name), signal);
  }
  getNode(name: string, signal?: AbortSignal) {
    return this.run("getNode", [name], () => this.one(this.nodes, undefined, name), signal);
  }
  listNodes(limit: number, signal?: AbortSignal) {
    return this.run("listNodes", [limit], () => this.nodes.slice(0, limit), signal);
  }
  listResourceQuotas(ns: string, signal?: AbortSignal) {
    return this.run("listResourceQuotas", [ns], () => this.quotas.filter((q) => q.metadata?.namespace === ns), signal);
  }
  getConfigMap(ns: string, name: string, signal?: AbortSignal) {
    return this.run("getConfigMap", [ns, name], () => this.one(this.configMaps, ns, name), signal);
  }
  tail(req: LogRequest) {
    const { signal, ...args } = req;
    return this.run("tail", [args], () => {
      const log = this.logs.get(`${req.pod}/${req.container}:${req.previous ? "previous" : "current"}`);
      if (log === undefined) throw new HttpError(400);
      return log;
    }, signal);
  }
}

// ---- builders ------------------------------------------------------------------------------------

export const NS = "kt-test";
export const T0 = new Date("2026-12-09T15:00:00Z");
export const at = (s: number) => new Date(T0.getTime() + s * 1000);

export function deployment(name: string, opts: { revision: number; image?: string; changeCause?: string; ready?: number; unavailable?: number } = { revision: 1 }): V1Deployment {
  return {
    metadata: {
      name,
      namespace: NS,
      uid: `uid-deploy-${name}`,
      labels: { app: name },
      annotations: {
        "deployment.kubernetes.io/revision": String(opts.revision),
        ...(opts.changeCause ? { "kubernetes.io/change-cause": opts.changeCause } : {}),
      },
    },
    spec: {
      replicas: 1,
      selector: { matchLabels: { app: name } },
      strategy: { type: "RollingUpdate" },
      template: { metadata: { labels: { app: name } }, spec: { containers: [{ name: "app", image: opts.image ?? "busybox:1.36.1" }] } },
    },
    status: {
      replicas: 1,
      updatedReplicas: 1,
      readyReplicas: opts.ready ?? 0,
      availableReplicas: opts.ready ?? 0,
      unavailableReplicas: opts.unavailable ?? 1,
      conditions: [{ type: "Available", status: "False", reason: "MinimumReplicasUnavailable", message: "Deployment does not have minimum availability." }],
    },
  };
}

export function replicaSet(dep: string, hash: string, opts: { revision: number; image?: string; ready?: number; changeCause?: string }): V1ReplicaSet {
  return {
    metadata: {
      name: `${dep}-${hash}`,
      namespace: NS,
      labels: { app: dep, "pod-template-hash": hash },
      annotations: {
        "deployment.kubernetes.io/revision": String(opts.revision),
        ...(opts.changeCause ? { "kubernetes.io/change-cause": opts.changeCause } : {}),
      },
      ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: dep, uid: `uid-deploy-${dep}`, controller: true }],
      creationTimestamp: at(opts.revision * 10),
    },
    spec: { selector: { matchLabels: { app: dep } }, template: { spec: { containers: [{ name: "app", image: opts.image ?? "busybox:1.36.1" }] } } },
    status: { replicas: 1, readyReplicas: opts.ready ?? 0, availableReplicas: opts.ready ?? 0 },
  };
}

/**
 * The projected volume the ServiceAccount admission controller adds to every pod on a real
 * cluster (Kubernetes >= 1.21). It mounts the ConfigMap kube-root-ca.crt, so it must not look like
 * app configuration to the rules.
 */
export function serviceAccountVolume(suffix: string): NonNullable<NonNullable<V1Pod["spec"]>["volumes"]>[number] {
  return {
    name: `kube-api-access-${suffix.slice(0, 5)}`,
    projected: {
      defaultMode: 420,
      sources: [
        { serviceAccountToken: { expirationSeconds: 3607, path: "token" } },
        { configMap: { name: "kube-root-ca.crt", items: [{ key: "ca.crt", path: "ca.crt" }] } },
        { downwardAPI: { items: [{ path: "namespace", fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" } }] } },
      ],
    },
  };
}

/** A pod as the API server returns it, including the injected ServiceAccount volume. */
export function pod(dep: string, hash: string, suffix: string, spec: Partial<NonNullable<V1Pod["spec"]>>, status: NonNullable<V1Pod["status"]>): V1Pod {
  const base: NonNullable<V1Pod["spec"]> = { containers: [{ name: "app", image: "busybox:1.36.1" }], restartPolicy: "Always", ...spec };
  base.volumes = [...(spec.volumes ?? []), serviceAccountVolume(suffix)];
  return {
    metadata: {
      name: `${dep}-${hash}-${suffix}`,
      namespace: NS,
      uid: `uid-pod-${suffix}`,
      labels: { app: dep, "pod-template-hash": hash },
      ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: `${dep}-${hash}`, uid: `uid-rs-${hash}`, controller: true }],
      creationTimestamp: T0,
    },
    spec: base,
    status,
  };
}

let eventSeq = 0;
export function event(kind: string, name: string, reason: string, message: string, opts: { type?: string; count?: number; at?: number } = {}): CoreV1Event {
  eventSeq++;
  return {
    metadata: { name: `${name}.${eventSeq.toString(16).padStart(8, "0")}`, namespace: NS, uid: `uid-ev-${eventSeq}` },
    involvedObject: { kind, name, namespace: NS },
    reason,
    message,
    type: opts.type ?? "Warning",
    count: opts.count ?? 1,
    firstTimestamp: at(opts.at ?? 0),
    lastTimestamp: at(opts.at ?? 0),
    source: { component: "kubelet" },
  };
}

export function node(name: string, opts: { cpu?: string; taints?: Array<{ key: string; value?: string; effect: string }> } = {}): V1Node {
  return {
    metadata: { name, labels: { "kubernetes.io/hostname": name } },
    spec: { taints: opts.taints ?? [] },
    status: {
      capacity: { cpu: opts.cpu ?? "8", memory: "16Gi", pods: "110" },
      allocatable: { cpu: opts.cpu ?? "8", memory: "15Gi", pods: "110" },
      conditions: [
        { type: "MemoryPressure", status: "False" },
        { type: "DiskPressure", status: "False" },
        { type: "Ready", status: "True", reason: "KubeletReady" },
      ],
    },
  };
}
