/**
 * Pure mappers from client-node objects to evidence payloads. No I/O. client-node v2
 * deserialises date-time fields to `Date`, so every timestamp goes through `iso()`.
 */
import type {
  CoreV1Event,
  V1Container,
  V1ContainerState,
  V1ContainerStatus,
  V1Deployment,
  V1Node,
  V1OwnerReference,
  V1Pod,
  V1PodCondition,
  V1Probe,
  V1ReplicaSet,
  V1ResourceQuota,
} from "@kubernetes/client-node";
import type { ContainerState, EvidenceKind, EvidenceOf } from "../types.js";

type Data<K extends EvidenceKind> = EvidenceOf<K>["data"];

export const REVISION_ANNOTATION = "deployment.kubernetes.io/revision";
export const CHANGE_CAUSE_ANNOTATION = "kubernetes.io/change-cause";

export function iso(d: Date | string | undefined | null): string | undefined {
  if (d === undefined || d === null) return undefined;
  if (d instanceof Date) return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  return d;
}

/** Drops keys whose value is undefined, so JSON output and equality checks stay clean. */
export function compact<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

function intOrUndefined(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}

export function controllerOwner(refs: V1OwnerReference[] | undefined): { kind: string; name: string } | undefined {
  const ref = refs?.find((r) => r.controller) ?? refs?.[0];
  return ref ? { kind: ref.kind, name: ref.name } : undefined;
}

function conditions(cs: Array<V1PodCondition | { type: string; status: string; reason?: string; message?: string }> | undefined) {
  return (cs ?? []).map((c) => compact({ type: c.type, status: c.status, reason: c.reason, message: c.message }));
}

export function containerState(s: V1ContainerState | undefined): ContainerState | undefined {
  if (!s) return undefined;
  if (s.waiting) return compact({ kind: "waiting" as const, reason: s.waiting.reason, message: s.waiting.message });
  if (s.running) return compact({ kind: "running" as const, startedAt: iso(s.running.startedAt) });
  if (s.terminated) {
    const t = s.terminated;
    return compact({
      kind: "terminated" as const,
      reason: t.reason,
      message: t.message,
      exitCode: t.exitCode,
      signal: t.signal,
      startedAt: iso(t.startedAt),
      finishedAt: iso(t.finishedAt),
    });
  }
  return undefined;
}

export function describeState(s: ContainerState | undefined): string {
  if (!s) return "unknown";
  const parts: string[] = [s.kind];
  if (s.reason) parts.push(s.reason);
  if (s.exitCode !== undefined) parts.push(`exit=${s.exitCode}`);
  return parts.join(" ");
}

export function probe(p: V1Probe | undefined) {
  if (!p) return undefined;
  let handler = "unknown";
  if (p.httpGet) handler = `httpGet ${p.httpGet.scheme === "HTTPS" ? "https " : ""}:${String(p.httpGet.port)}${p.httpGet.path ?? "/"}`;
  else if (p.tcpSocket) handler = `tcpSocket :${String(p.tcpSocket.port)}`;
  else if (p.exec) handler = `exec ${(p.exec.command ?? []).join(" ")}`;
  else if (p.grpc) handler = `grpc :${p.grpc.port}`;
  return compact({
    handler,
    initialDelaySeconds: p.initialDelaySeconds,
    periodSeconds: p.periodSeconds,
    timeoutSeconds: p.timeoutSeconds,
    failureThreshold: p.failureThreshold,
  });
}

function env(c: V1Container) {
  return (c.env ?? []).map((e) => {
    const vf = e.valueFrom;
    let from: string | undefined;
    if (vf?.secretKeyRef) from = `secretKeyRef ${vf.secretKeyRef.name ?? ""}/${vf.secretKeyRef.key}`;
    else if (vf?.configMapKeyRef) from = `configMapKeyRef ${vf.configMapKeyRef.name ?? ""}/${vf.configMapKeyRef.key}`;
    else if (vf?.fieldRef) from = `fieldRef ${vf.fieldRef.fieldPath}`;
    else if (vf?.resourceFieldRef) from = `resourceFieldRef ${vf.resourceFieldRef.resource}`;
    return compact({ name: e.name, value: e.value, from });
  });
}

function envFrom(c: V1Container): string[] {
  return (c.envFrom ?? []).map((e) => {
    const prefix = e.prefix ? ` prefix=${e.prefix}` : "";
    if (e.configMapRef) return `configMapRef ${e.configMapRef.name ?? ""}${prefix}`;
    if (e.secretRef) return `secretRef ${e.secretRef.name ?? ""}${prefix}`;
    return `unknown${prefix}`;
  });
}

function stringRecord(r: Record<string, unknown> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(r ?? {}).map(([k, v]) => [k, String(v)]));
}

export function podData(pod: V1Pod): Data<"pod"> {
  const m = pod.metadata;
  return compact({
    namespace: m?.namespace ?? "",
    name: m?.name ?? "",
    phase: pod.status?.phase ?? "Unknown",
    reason: pod.status?.reason,
    message: pod.status?.message,
    nodeName: pod.spec?.nodeName,
    startTime: iso(pod.status?.startTime),
    createdAt: iso(m?.creationTimestamp),
    deletionRequested: m?.deletionTimestamp !== undefined,
    owner: controllerOwner(m?.ownerReferences),
    qosClass: pod.status?.qosClass,
    restartPolicy: pod.spec?.restartPolicy,
    nodeSelector: { ...(pod.spec?.nodeSelector ?? {}) },
    tolerations: (pod.spec?.tolerations ?? []).map(
      (t) =>
        `${t.key ?? "*"}${t.operator === "Exists" ? "" : `=${t.value ?? ""}`}:${t.effect ?? "*"}` +
        (t.tolerationSeconds !== undefined ? ` for ${t.tolerationSeconds}s` : ""),
    ),
    conditions: conditions(pod.status?.conditions),
  });
}

export function podSummary(d: Data<"pod">): string {
  const extra = [d.reason, d.nodeName ? `node=${d.nodeName}` : "unscheduled", d.deletionRequested ? "terminating" : undefined]
    .filter(Boolean)
    .join(", ");
  return `Pod ${d.name} is ${d.phase}${extra ? ` (${extra})` : ""}`;
}

export function containerData(pod: V1Pod, c: V1Container, status: V1ContainerStatus | undefined, init: boolean): Data<"container"> {
  return compact({
    pod: pod.metadata?.name ?? "",
    name: c.name,
    init,
    image: c.image ?? status?.image ?? "",
    ready: status?.ready ?? false,
    started: status?.started,
    restartCount: status?.restartCount ?? 0,
    state: containerState(status?.state) ?? { kind: "unknown" as const },
    lastState: containerState(status?.lastState),
    requests: stringRecord(c.resources?.requests),
    limits: stringRecord(c.resources?.limits),
    ports: (c.ports ?? []).map((p) => p.containerPort),
    readinessProbe: probe(c.readinessProbe),
    livenessProbe: probe(c.livenessProbe),
    startupProbe: probe(c.startupProbe),
    command: [...(c.command ?? []), ...(c.args ?? [])],
    env: env(c),
    envFrom: envFrom(c),
  });
}

export function containerSummary(d: Data<"container">): string {
  const last = d.lastState ? `; last ${describeState(d.lastState)}` : "";
  return `${d.init ? "Init container" : "Container"} ${d.name} in ${d.pod}: ${describeState(d.state)}, ready=${String(d.ready)}, restarts=${d.restartCount}${last}`;
}

export function eventTime(e: CoreV1Event): string | undefined {
  return iso(e.lastTimestamp) ?? iso(e.series?.lastObservedTime) ?? iso(e.eventTime) ?? iso(e.firstTimestamp);
}

export function eventData(e: CoreV1Event): Data<"event"> {
  return compact({
    type: e.type ?? "Normal",
    reason: e.reason ?? "",
    message: (e.message ?? "").trim(),
    count: e.count ?? e.series?.count ?? 1,
    involvedObject: { kind: e.involvedObject.kind ?? "", name: e.involvedObject.name ?? "" },
    source: e.source?.component ?? e.reportingComponent,
    firstTimestamp: iso(e.firstTimestamp) ?? iso(e.eventTime),
    lastTimestamp: eventTime(e),
  });
}

export function eventSummary(d: Data<"event">): string {
  return `${d.type} ${d.reason} (x${d.count}) on ${d.involvedObject.kind}/${d.involvedObject.name}: ${d.message}`;
}

export function replicaSetData(rs: V1ReplicaSet): Data<"replicaset"> {
  const a = rs.metadata?.annotations ?? {};
  return compact({
    name: rs.metadata?.name ?? "",
    revision: intOrUndefined(a[REVISION_ANNOTATION]),
    changeCause: a[CHANGE_CAUSE_ANNOTATION],
    owner: controllerOwner(rs.metadata?.ownerReferences),
    createdAt: iso(rs.metadata?.creationTimestamp),
    replicas: rs.status?.replicas ?? 0,
    readyReplicas: rs.status?.readyReplicas ?? 0,
    availableReplicas: rs.status?.availableReplicas ?? 0,
    images: (rs.spec?.template?.spec?.containers ?? []).map((c) => c.image ?? ""),
  });
}

export function replicaSetSummary(d: Data<"replicaset">): string {
  const rev = d.revision !== undefined ? ` revision ${d.revision}` : "";
  const cause = d.changeCause ? ` "${d.changeCause}"` : "";
  return `ReplicaSet ${d.name}${rev}${cause}: ${d.readyReplicas}/${d.replicas} ready, images ${d.images.join(", ")}`;
}

export function deploymentData(dep: V1Deployment): Data<"deployment"> {
  const a = dep.metadata?.annotations ?? {};
  const s = dep.status;
  return compact({
    name: dep.metadata?.name ?? "",
    revision: intOrUndefined(a[REVISION_ANNOTATION]),
    changeCause: a[CHANGE_CAUSE_ANNOTATION],
    replicas: dep.spec?.replicas ?? 1,
    updatedReplicas: s?.updatedReplicas ?? 0,
    readyReplicas: s?.readyReplicas ?? 0,
    availableReplicas: s?.availableReplicas ?? 0,
    unavailableReplicas: s?.unavailableReplicas ?? 0,
    strategy: dep.spec?.strategy?.type,
    progressDeadlineSeconds: dep.spec?.progressDeadlineSeconds,
    images: (dep.spec?.template?.spec?.containers ?? []).map((c) => c.image ?? ""),
    conditions: conditions(s?.conditions),
  });
}

export function deploymentSummary(d: Data<"deployment">): string {
  const failing = d.conditions.filter((c) => c.status !== "True").map((c) => `${c.type}=${c.status}${c.reason ? ` (${c.reason})` : ""}`);
  return `Deployment ${d.name}: ${d.readyReplicas}/${d.replicas} ready, ${d.updatedReplicas} updated, ${d.unavailableReplicas} unavailable${failing.length ? `; ${failing.join(", ")}` : ""}`;
}

export function nodeData(n: V1Node): Data<"node"> {
  return {
    name: n.metadata?.name ?? "",
    unschedulable: n.spec?.unschedulable ?? false,
    conditions: conditions(n.status?.conditions),
    capacity: stringRecord(n.status?.capacity),
    allocatable: stringRecord(n.status?.allocatable),
    taints: (n.spec?.taints ?? []).map((t) => `${t.key}${t.value ? `=${t.value}` : ""}:${t.effect}`),
    labels: { ...(n.metadata?.labels ?? {}) },
  };
}

export function nodeSummary(d: Data<"node">): string {
  const bad = d.conditions.filter((c) => (c.type === "Ready" ? c.status !== "True" : c.status === "True"));
  const state = bad.length ? bad.map((c) => `${c.type}=${c.status}`).join(", ") : "Ready, no pressure";
  return `Node ${d.name}: ${state}; allocatable cpu=${d.allocatable.cpu ?? "?"} memory=${d.allocatable.memory ?? "?"}${d.taints.length ? `; taints ${d.taints.join(", ")}` : ""}${d.unschedulable ? "; cordoned" : ""}`;
}

export function quotaData(q: V1ResourceQuota): Data<"quota"> {
  return {
    name: q.metadata?.name ?? "",
    hard: stringRecord(q.status?.hard ?? q.spec?.hard),
    used: stringRecord(q.status?.used),
  };
}

export function quotaSummary(d: Data<"quota">): string {
  const parts = Object.keys(d.hard)
    .sort()
    .map((k) => `${k} ${d.used[k] ?? "0"}/${d.hard[k]}`);
  return `ResourceQuota ${d.name}: ${parts.join(", ")}`;
}

/** Label selector string from a Deployment's matchLabels (matchExpressions are not supported). */
export function selectorString(dep: V1Deployment): string | undefined {
  const labels = dep.spec?.selector?.matchLabels;
  if (!labels || Object.keys(labels).length === 0) return undefined;
  return Object.entries(labels)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}
