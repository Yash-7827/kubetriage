import { AppsV1Api, CoreV1Api, type KubeConfig } from "@kubernetes/client-node";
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
 */
export interface ClusterReader {
  getPod(namespace: string, name: string): Promise<V1Pod>; // get pods
  listPods(namespace: string, labelSelector: string): Promise<V1Pod[]>; // list pods
  listEvents(namespace: string, fieldSelector: string): Promise<CoreV1Event[]>; // list events
  getReplicaSet(namespace: string, name: string): Promise<V1ReplicaSet>; // get replicasets
  listReplicaSets(namespace: string, labelSelector: string): Promise<V1ReplicaSet[]>; // list replicasets
  getDeployment(namespace: string, name: string): Promise<V1Deployment>; // get deployments
  getNode(name: string): Promise<V1Node>; // get nodes
  listNodes(limit: number): Promise<V1Node[]>; // list nodes
  listResourceQuotas(namespace: string): Promise<V1ResourceQuota[]>; // list resourcequotas
  getConfigMap(namespace: string, name: string): Promise<V1ConfigMap>; // get configmaps
}

/** RBAC the collector needs. `deploy/rbac.yaml` must grant exactly these (tested). */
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

export function createClusterReader(kc: KubeConfig): { reader: ClusterReader; logs: LogSource } {
  const core = kc.makeApiClient(CoreV1Api);
  const apps = kc.makeApiClient(AppsV1Api);
  const reader: ClusterReader = {
    getPod: (namespace, name) => core.readNamespacedPod({ namespace, name }),
    listPods: async (namespace, labelSelector) =>
      (await core.listNamespacedPod({ namespace, labelSelector, limit: LIST_LIMIT })).items,
    listEvents: async (namespace, fieldSelector) =>
      (await core.listNamespacedEvent({ namespace, fieldSelector, limit: LIST_LIMIT })).items,
    getReplicaSet: (namespace, name) => apps.readNamespacedReplicaSet({ namespace, name }),
    listReplicaSets: async (namespace, labelSelector) =>
      (await apps.listNamespacedReplicaSet({ namespace, labelSelector, limit: LIST_LIMIT })).items,
    getDeployment: (namespace, name) => apps.readNamespacedDeployment({ namespace, name }),
    getNode: (name) => core.readNode({ name }),
    listNodes: async (limit) => (await core.listNode({ limit })).items,
    listResourceQuotas: async (namespace) =>
      (await core.listNamespacedResourceQuota({ namespace, limit: LIST_LIMIT })).items,
    getConfigMap: (namespace, name) => core.readNamespacedConfigMap({ namespace, name }),
  };
  return { reader, logs: new K8sLogSource(core) };
}
