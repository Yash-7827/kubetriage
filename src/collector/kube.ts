import {
  AppsV1Api,
  CoreV1Api,
  Observable,
  type ConfigurationOptions,
  type KubeConfig,
  type RequestContext,
  type ResponseContext,
} from "@kubernetes/client-node";
import type {
  CoreV1Event,
  V1ConfigMap,
  V1Deployment,
  V1Node,
  V1Pod,
  V1ReplicaSet,
  V1ResourceQuota,
} from "@kubernetes/client-node";
import { K8sLogSource } from "../logsource/k8s.js";
import type { LogSource } from "../logsource/types.js";

/**
 * Every Kubernetes read the collector performs. Read-only by construction: there is no method
 * that writes, execs or touches Secrets. Tests provide a fake; `createClusterReader` wraps
 * client-node. Each method lists its RBAC need so `REQUIRED_PERMISSIONS` stays in sync.
 * `signal` aborts the HTTP request itself (the collector's deadline), not just the wait for it.
 */
export interface ClusterReader {
  getPod(namespace: string, name: string, signal?: AbortSignal): Promise<V1Pod>; // get pods
  listPods(namespace: string, labelSelector: string, signal?: AbortSignal): Promise<V1Pod[]>; // list pods
  listEvents(namespace: string, fieldSelector: string, signal?: AbortSignal): Promise<CoreV1Event[]>; // list events
  getReplicaSet(namespace: string, name: string, signal?: AbortSignal): Promise<V1ReplicaSet>; // get replicasets
  listReplicaSets(namespace: string, labelSelector: string, signal?: AbortSignal): Promise<V1ReplicaSet[]>; // list replicasets
  getDeployment(namespace: string, name: string, signal?: AbortSignal): Promise<V1Deployment>; // get deployments
  getNode(name: string, signal?: AbortSignal): Promise<V1Node>; // get nodes
  listNodes(limit: number, signal?: AbortSignal): Promise<V1Node[]>; // list nodes
  listResourceQuotas(namespace: string, signal?: AbortSignal): Promise<V1ResourceQuota[]>; // list resourcequotas
  getConfigMap(namespace: string, name: string, signal?: AbortSignal): Promise<V1ConfigMap>; // get configmaps
}

/**
 * RBAC the collector needs. `deploy/rbac.yaml` grants exactly these (test/rbac.test.ts):
 * configmaps through the per-namespace `kubetriage-configmap-reader`, the rest cluster-wide.
 */
export const REQUIRED_PERMISSIONS = [
  { apiGroup: "", resource: "pods", verbs: ["get", "list"] },
  { apiGroup: "", resource: "pods/log", verbs: ["get"] },
  { apiGroup: "", resource: "events", verbs: ["list"] },
  { apiGroup: "", resource: "nodes", verbs: ["get", "list"] },
  { apiGroup: "", resource: "resourcequotas", verbs: ["list"] },
  { apiGroup: "", resource: "configmaps", verbs: ["get"] },
  { apiGroup: "apps", resource: "replicasets", verbs: ["get", "list"] },
  { apiGroup: "apps", resource: "deployments", verbs: ["get"] },
] as const;

/** Cap on list calls so a huge namespace cannot blow the collection budget. */
const LIST_LIMIT = 200;

/**
 * client-node v2 has no per-call AbortSignal parameter; a request middleware can attach one to
 * the outgoing request (RequestContext.setSignal), which the fetch layer honours. The object-param
 * API hands options straight to the Observable API, so the middleware returns client-node's own
 * Observable. "append" keeps the KubeConfig's auth middleware. Tested end to end against a local
 * HTTP server in test/kube-http.test.ts.
 */
export function withSignal(signal: AbortSignal | undefined): ConfigurationOptions | undefined {
  if (!signal) return undefined;
  return {
    middleware: [
      {
        pre: (ctx: RequestContext) => {
          ctx.setSignal(signal);
          return new Observable(Promise.resolve(ctx));
        },
        post: (res: ResponseContext) => new Observable(Promise.resolve(res)),
      },
    ],
    middlewareMergeStrategy: "append",
  };
}

export function createClusterReader(kc: KubeConfig): { reader: ClusterReader; logs: LogSource } {
  const core = kc.makeApiClient(CoreV1Api);
  const apps = kc.makeApiClient(AppsV1Api);
  const reader: ClusterReader = {
    getPod: (namespace, name, signal) => core.readNamespacedPod({ namespace, name }, withSignal(signal)),
    listPods: async (namespace, labelSelector, signal) =>
      (await core.listNamespacedPod({ namespace, labelSelector, limit: LIST_LIMIT }, withSignal(signal))).items,
    listEvents: async (namespace, fieldSelector, signal) =>
      (await core.listNamespacedEvent({ namespace, fieldSelector, limit: LIST_LIMIT }, withSignal(signal))).items,
    getReplicaSet: (namespace, name, signal) => apps.readNamespacedReplicaSet({ namespace, name }, withSignal(signal)),
    listReplicaSets: async (namespace, labelSelector, signal) =>
      (await apps.listNamespacedReplicaSet({ namespace, labelSelector, limit: LIST_LIMIT }, withSignal(signal))).items,
    getDeployment: (namespace, name, signal) => apps.readNamespacedDeployment({ namespace, name }, withSignal(signal)),
    getNode: (name, signal) => core.readNode({ name }, withSignal(signal)),
    listNodes: async (limit, signal) => (await core.listNode({ limit }, withSignal(signal))).items,
    listResourceQuotas: async (namespace, signal) =>
      (await core.listNamespacedResourceQuota({ namespace, limit: LIST_LIMIT }, withSignal(signal))).items,
    getConfigMap: (namespace, name, signal) => core.readNamespacedConfigMap({ namespace, name }, withSignal(signal)),
  };
  return { reader, logs: new K8sLogSource(core) };
}
