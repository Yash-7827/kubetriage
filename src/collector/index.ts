/**
 * Collector: Kubernetes API -> EvidenceBundle (SOW §5, FR-2). Read-only; every API failure is
 * turned into evidence (403 -> `missing-permission`, other errors -> `collection-error`), so
 * collection never throws for cluster problems. The bundle it returns is NOT redacted: pass it
 * through `redactBundle()` before rules, the agent or any output.
 */
import type { CoreV1Event, V1ConfigMap, V1Deployment, V1Pod, V1ReplicaSet } from "@kubernetes/client-node";
import { apiStatus, CollectTimeout, errorMessage } from "../errors.js";
import { LOG_LIMIT_BYTES, LOG_TAIL_LINES, type LogSource } from "../logsource/types.js";
import type { TriageTarget } from "../target.js";
import { EvidenceBundleSchema, type EvidenceBundle, type EvidenceItem, type EvidenceOf } from "../types.js";
import type { ClusterReader } from "./kube.js";
import * as map from "./map.js";

export interface CollectOptions {
  /** Overall collection deadline (FR-2). Default 15 s. */
  timeoutMs?: number;
  /** Pods examined for a Deployment target. Default 3. */
  maxPods?: number;
  now?: () => Date;
}

export interface CollectDeps {
  reader: ClusterReader;
  logs: LogSource;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_EVENTS = 100;
const MAX_NODES_WHEN_PENDING = 10;
const MAX_CONFIGMAPS = 5;
const CONFIGMAP_VALUE_LIMIT = 4096;
const CONFIGMAP_MAX_KEYS = 30;

type Perm = { verb: string; resource: string; namespace?: string; name?: string };
type Outcome<T> = { ok: true; value: T } | { ok: false; status?: number };

type RefUse = EvidenceOf<"reference">["data"]["usedBy"][number];
interface RefAcc {
  refKind: "Secret" | "ConfigMap";
  name: string;
  keys: Set<string>;
  usedBy: RefUse[];
}

class Collection {
  readonly items: EvidenceItem[] = [];
  private readonly ids = new Set<string>();
  private readonly events = new Map<string, CoreV1Event>();
  private readonly perms = new Set<string>();
  private readonly skipped: string[] = [];
  private errorSeq = 0;
  readonly refs = new Map<string, RefAcc>();
  readonly seenNodes = new Set<string>();
  listedNodes = false;

  constructor(
    readonly target: TriageTarget,
    private readonly deadline: number,
    private readonly nowMs: () => number,
  ) {}

  add(item: EvidenceItem): void {
    if (this.ids.has(item.id)) return;
    this.ids.add(item.id);
    this.items.push(item);
  }

  /**
   * Runs one API read. 403 -> missing-permission evidence; 404 -> {ok:false,status:404} with no
   * evidence (the caller decides what a 404 means); anything else -> collection-error evidence.
   */
  async call<T>(step: string, perm: Perm, fn: (signal: AbortSignal) => Promise<T>): Promise<Outcome<T>> {
    const remaining = this.deadline - this.nowMs();
    if (remaining <= 0) {
      this.skipped.push(step);
      return { ok: false };
    }
    // The deadline aborts the HTTP request itself (FR-2), so a hung API call cannot keep the
    // process or a socket alive. Racing against `aborted` also covers readers that ignore it.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new CollectTimeout(step)), remaining);
    const aborted = new Promise<never>((_, reject) => {
      ac.signal.addEventListener("abort", () => reject(ac.signal.reason as Error), { once: true });
    });
    aborted.catch(() => undefined); // only observed through the race below
    try {
      const value = await Promise.race([fn(ac.signal), aborted]);
      return { ok: true, value };
    } catch (err) {
      if (ac.signal.aborted) {
        this.skipped.push(step);
        return { ok: false };
      }
      const status = apiStatus(err);
      if (status === 403) {
        this.missingPermission(perm, errorMessage(err));
        return { ok: false, status };
      }
      if (status === 404) return { ok: false, status };
      this.add({
        id: `ev:error:${++this.errorSeq}`,
        kind: "collection-error",
        summary: `Could not ${step}: ${errorMessage(err)}`,
        data: map.compact({ step, message: errorMessage(err), status }),
      });
      return status === undefined ? { ok: false } : { ok: false, status };
    } finally {
      clearTimeout(timer);
    }
  }

  private missingPermission(perm: Perm, message: string): void {
    const key = `${perm.verb}:${perm.resource}:${perm.namespace ?? ""}`;
    if (this.perms.has(key)) return;
    this.perms.add(key);
    const scope = perm.namespace ? ` in namespace ${perm.namespace}` : " (cluster scope)";
    this.add({
      id: `ev:rbac:${perm.verb}:${perm.resource}${perm.namespace ? `:${perm.namespace}` : ""}`,
      kind: "missing-permission",
      summary: `Missing RBAC permission: ${perm.verb} ${perm.resource}${scope}`,
      data: map.compact({ verb: perm.verb, resource: perm.resource, namespace: perm.namespace, name: perm.name, message }),
    });
  }

  addEvents(events: CoreV1Event[]): void {
    for (const e of events) {
      const key = e.metadata?.uid ?? e.metadata?.name ?? `${e.reason ?? ""}:${e.message ?? ""}:${map.eventTime(e) ?? ""}`;
      this.events.set(key, e);
    }
  }

  /** Numbers events deterministically (oldest first) and appends the deadline note, if any. */
  finish(): EvidenceItem[] {
    const sorted = [...this.events.values()]
      .sort((a, b) => (map.eventTime(a) ?? "").localeCompare(map.eventTime(b) ?? "") || (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
      .slice(-MAX_EVENTS);
    sorted.forEach((e, i) => {
      const data = map.eventData(e);
      this.add({ id: `ev:event:${i + 1}`, kind: "event", summary: map.eventSummary(data), data });
    });
    if (this.skipped.length > 0) {
      this.add({
        id: `ev:error:${++this.errorSeq}`,
        kind: "collection-error",
        summary: `Collection deadline reached; skipped: ${this.skipped.join(", ")}`,
        data: { step: "deadline", message: `skipped: ${this.skipped.join(", ")}` },
      });
    }
    return this.items;
  }
}

export async function collect(target: TriageTarget, deps: CollectDeps, opts: CollectOptions = {}): Promise<EvidenceBundle> {
  const now = opts.now ?? (() => new Date());
  const started = now();
  const nowMs = () => now().getTime();
  const c = new Collection(target, started.getTime() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS), nowMs);
  const ns = target.namespace;

  if (target.kind === "pod") {
    const res = await c.call(`get pod ${target.name}`, { verb: "get", resource: "pods", namespace: ns, name: target.name }, (signal) =>
      deps.reader.getPod(ns, target.name, signal),
    );
    if (res.ok) {
      await collectPod(c, deps, res.value);
      await collectOwnerChain(c, deps, res.value);
    } else if (res.status === 404) {
      c.add({
        id: `ev:notfound:pod:${target.name}`,
        kind: "not-found",
        summary: `Pod ${target.name} not found in ${ns}; falling back to its owner and recent events`,
        data: { kind: "Pod", namespace: ns, name: target.name },
      });
      await podEvents(c, deps, target.name);
      await collectGonePodOwner(c, deps, target.name);
    } else {
      // 403 or another error is already recorded; events may still be readable.
      await podEvents(c, deps, target.name);
    }
  } else {
    const res = await c.call(`get deployment ${target.name}`, { verb: "get", resource: "deployments", namespace: ns, name: target.name }, (signal) =>
      deps.reader.getDeployment(ns, target.name, signal),
    );
    if (res.ok) await collectDeployment(c, deps, res.value, opts.maxPods ?? 3);
    else if (res.status === 404) {
      c.add({
        id: `ev:notfound:deployment:${target.name}`,
        kind: "not-found",
        summary: `Deployment ${target.name} not found in ${ns}`,
        data: { kind: "Deployment", namespace: ns, name: target.name },
      });
    }
  }

  await collectReferences(c, deps);
  await collectQuotas(c, deps);

  const items = c.finish();
  return EvidenceBundleSchema.parse({
    schemaVersion: 1,
    target,
    collectedAt: started.toISOString(),
    durationMs: Math.max(0, nowMs() - started.getTime()),
    items,
    redaction: { applied: false, counts: {} },
  });
}

// ---- pods ------------------------------------------------------------------------------------

async function collectPod(c: Collection, deps: CollectDeps, pod: V1Pod): Promise<void> {
  const podName = pod.metadata?.name ?? "";
  const ns = c.target.namespace;
  const pd = map.podData(pod);
  c.add({ id: `ev:pod:${podName}`, kind: "pod", summary: map.podSummary(pd), data: pd });

  const specs = [
    ...(pod.spec?.initContainers ?? []).map((spec) => ({ spec, init: true })),
    ...(pod.spec?.containers ?? []).map((spec) => ({ spec, init: false })),
  ];
  const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];

  for (const { spec, init } of specs) {
    const status = statuses.find((s) => s.name === spec.name);
    const cd = map.containerData(pod, spec, status, init);
    c.add({ id: `ev:container:${podName}/${spec.name}`, kind: "container", summary: map.containerSummary(cd), data: cd });

    // An init container that completed successfully has nothing to tell us.
    if (init && cd.state.kind === "terminated" && cd.state.exitCode === 0 && !cd.lastState) continue;
    // Only fetch logs for instances that actually ran; a never-started container answers 400.
    if (cd.state.kind === "running" || cd.state.kind === "terminated") {
      await containerLog(c, deps, ns, podName, spec.name, false);
    }
    if (cd.lastState?.kind === "terminated") {
      await containerLog(c, deps, ns, podName, spec.name, true);
    }
  }

  await podEvents(c, deps, podName);
  collectPodReferences(c, pod);

  const nodeName = pod.spec?.nodeName;
  if (nodeName && !c.seenNodes.has(nodeName)) {
    c.seenNodes.add(nodeName);
    const res = await c.call(`get node ${nodeName}`, { verb: "get", resource: "nodes", name: nodeName }, (signal) => deps.reader.getNode(nodeName, signal));
    if (res.ok) {
      const nd = map.nodeData(res.value);
      c.add({ id: `ev:node:${nd.name}`, kind: "node", summary: map.nodeSummary(nd), data: nd });
    }
  } else if (!nodeName && !c.listedNodes) {
    // Unscheduled pod: the scheduler's verdict is in events; node capacity, taints and labels explain it.
    c.listedNodes = true;
    const res = await c.call("list nodes", { verb: "list", resource: "nodes" }, (signal) => deps.reader.listNodes(MAX_NODES_WHEN_PENDING, signal));
    if (res.ok) {
      for (const n of res.value) {
        const nd = map.nodeData(n);
        c.seenNodes.add(nd.name);
        c.add({ id: `ev:node:${nd.name}`, kind: "node", summary: map.nodeSummary(nd), data: nd });
      }
    }
  }
}

async function containerLog(c: Collection, deps: CollectDeps, ns: string, pod: string, container: string, previous: boolean): Promise<void> {
  const which = previous ? "previous" : "current";
  const res = await c.call(`read ${which} log of ${pod}/${container}`, { verb: "get", resource: "pods/log", namespace: ns, name: pod }, (signal) =>
    deps.logs.tail({ namespace: ns, pod, container, previous, tailLines: LOG_TAIL_LINES, limitBytes: LOG_LIMIT_BYTES, signal }),
  );
  if (!res.ok) return;
  const { text, lineCount, truncated } = capLog(res.value);
  c.add({
    id: `ev:log:${pod}/${container}:${which}`,
    kind: "log",
    summary: `${previous ? "Previous" : "Current"} log of ${pod}/${container} (${lineCount} lines${truncated ? ", truncated" : ""})`,
    data: { pod, container, previous, text, lineCount, truncated },
  });
}

/** Enforces the line/byte caps client-side too, keeping the newest lines. */
export function capLog(raw: string): { text: string; lineCount: number; truncated: boolean } {
  let text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  let truncated = Buffer.byteLength(raw, "utf8") >= LOG_LIMIT_BYTES;
  let lines = text === "" ? [] : text.split("\n");
  if (lines.length > LOG_TAIL_LINES) {
    lines = lines.slice(-LOG_TAIL_LINES);
    truncated = true;
  }
  text = lines.join("\n");
  while (Buffer.byteLength(text, "utf8") > LOG_LIMIT_BYTES && lines.length > 0) {
    lines.shift();
    text = lines.join("\n");
    truncated = true;
  }
  return { text, lineCount: lines.length, truncated };
}

async function podEvents(c: Collection, deps: CollectDeps, name: string): Promise<void> {
  await objectEvents(c, deps, "Pod", name);
}

async function objectEvents(c: Collection, deps: CollectDeps, kind: string, name: string): Promise<void> {
  const ns = c.target.namespace;
  const res = await c.call(`list events for ${kind}/${name}`, { verb: "list", resource: "events", namespace: ns }, (signal) =>
    deps.reader.listEvents(ns, `involvedObject.kind=${kind},involvedObject.name=${name}`, signal),
  );
  if (res.ok) c.addEvents(res.value);
}

// ---- owners and rollout history ----------------------------------------------------------------

async function collectOwnerChain(c: Collection, deps: CollectDeps, pod: V1Pod): Promise<void> {
  const owner = map.controllerOwner(pod.metadata?.ownerReferences);
  if (owner?.kind !== "ReplicaSet") return;
  await collectReplicaSetAndDeployment(c, deps, owner.name);
}

/** Pod is gone: pods created by a Deployment are named `<replicaset>-<suffix>`. */
async function collectGonePodOwner(c: Collection, deps: CollectDeps, podName: string): Promise<void> {
  const cut = podName.lastIndexOf("-");
  if (cut <= 0) return;
  await collectReplicaSetAndDeployment(c, deps, podName.slice(0, cut));
}

async function collectReplicaSetAndDeployment(c: Collection, deps: CollectDeps, rsName: string): Promise<void> {
  const ns = c.target.namespace;
  const rs = await c.call(`get replicaset ${rsName}`, { verb: "get", resource: "replicasets", namespace: ns, name: rsName }, (signal) =>
    deps.reader.getReplicaSet(ns, rsName, signal),
  );
  if (!rs.ok) return;
  addReplicaSet(c, rs.value);
  await objectEvents(c, deps, "ReplicaSet", rsName);
  const dep = map.controllerOwner(rs.value.metadata?.ownerReferences);
  if (dep?.kind !== "Deployment") return;
  const d = await c.call(`get deployment ${dep.name}`, { verb: "get", resource: "deployments", namespace: ns, name: dep.name }, (signal) =>
    deps.reader.getDeployment(ns, dep.name, signal),
  );
  if (!d.ok) return;
  addDeployment(c, d.value);
  await objectEvents(c, deps, "Deployment", dep.name);
  await rolloutHistory(c, deps, d.value);
}

function addReplicaSet(c: Collection, rs: V1ReplicaSet): void {
  const d = map.replicaSetData(rs);
  c.add({ id: `ev:replicaset:${d.name}`, kind: "replicaset", summary: map.replicaSetSummary(d), data: d });
}

function addDeployment(c: Collection, dep: V1Deployment): void {
  const d = map.deploymentData(dep);
  c.add({ id: `ev:deployment:${d.name}`, kind: "deployment", summary: map.deploymentSummary(d), data: d });
}

/** Rollout history = the Deployment's ReplicaSets, each carrying its revision and change-cause. */
async function rolloutHistory(c: Collection, deps: CollectDeps, dep: V1Deployment): Promise<V1ReplicaSet[]> {
  const ns = c.target.namespace;
  const selector = map.selectorString(dep);
  if (!selector) return [];
  const res = await c.call(`list replicasets of ${dep.metadata?.name ?? ""}`, { verb: "list", resource: "replicasets", namespace: ns }, (signal) =>
    deps.reader.listReplicaSets(ns, selector, signal),
  );
  if (!res.ok) return [];
  const uid = dep.metadata?.uid;
  const owned = res.value.filter((rs) => rs.metadata?.ownerReferences?.some((r) => r.kind === "Deployment" && (uid ? r.uid === uid : r.name === dep.metadata?.name)));
  for (const rs of owned) addReplicaSet(c, rs);
  return owned;
}

async function collectDeployment(c: Collection, deps: CollectDeps, dep: V1Deployment, maxPods: number): Promise<void> {
  const ns = c.target.namespace;
  const name = dep.metadata?.name ?? "";
  addDeployment(c, dep);
  await objectEvents(c, deps, "Deployment", name);
  const replicaSets = await rolloutHistory(c, deps, dep);
  const revision = new Map(replicaSets.map((rs) => [rs.metadata?.name ?? "", map.replicaSetData(rs).revision ?? 0]));
  // ReplicaSet events carry FailedCreate (quota, admission); only the newest two matter.
  const newest = [...replicaSets].sort((a, b) => (revision.get(b.metadata?.name ?? "") ?? 0) - (revision.get(a.metadata?.name ?? "") ?? 0)).slice(0, 2);
  for (const rs of newest) await objectEvents(c, deps, "ReplicaSet", rs.metadata?.name ?? "");

  const selector = map.selectorString(dep);
  if (!selector) return;
  const res = await c.call(`list pods of ${name}`, { verb: "list", resource: "pods", namespace: ns }, (signal) => deps.reader.listPods(ns, selector, signal));
  if (!res.ok) return;
  const pods = res.value
    .filter((p) => {
      const owner = map.controllerOwner(p.metadata?.ownerReferences);
      return owner?.kind === "ReplicaSet" && revision.has(owner.name);
    })
    .sort((a, b) => podRank(b, revision) - podRank(a, revision) || (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
    .slice(0, maxPods);
  for (const p of pods) await collectPod(c, deps, p);
  if (pods.length === 0) collectPodReferences(c, { metadata: { name: `${name} (template)` }, spec: dep.spec?.template?.spec ?? { containers: [] } });
}

/** Higher = more interesting: not ready, newest revision, most restarts. */
function podRank(p: V1Pod, revision: Map<string, number>): number {
  const ready = p.status?.conditions?.find((cnd) => cnd.type === "Ready")?.status === "True";
  const owner = map.controllerOwner(p.metadata?.ownerReferences)?.name ?? "";
  const restarts = (p.status?.containerStatuses ?? []).reduce((n, s) => n + s.restartCount, 0);
  return (ready ? 0 : 1_000_000) + (revision.get(owner) ?? 0) * 1_000 + Math.min(restarts, 999);
}

// ---- Secret / ConfigMap references ---------------------------------------------------------------

function collectPodReferences(c: Collection, pod: V1Pod): void {
  const add = (refKind: RefAcc["refKind"], name: string | undefined, use: RefUse) => {
    if (!name) return;
    const key = `${refKind}/${name}`;
    const acc = c.refs.get(key) ?? { refKind, name, keys: new Set<string>(), usedBy: [] };
    if (use.key) acc.keys.add(use.key);
    if (!acc.usedBy.some((u) => JSON.stringify(u) === JSON.stringify(use))) acc.usedBy.push(use);
    c.refs.set(key, acc);
  };
  const spec = pod.spec;
  for (const ctr of [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])]) {
    for (const e of ctr.env ?? []) {
      const s = e.valueFrom?.secretKeyRef;
      if (s) add("Secret", s.name, map.compact({ container: ctr.name, via: "env" as const, key: s.key, optional: s.optional ?? false }));
      const cm = e.valueFrom?.configMapKeyRef;
      if (cm) add("ConfigMap", cm.name, map.compact({ container: ctr.name, via: "env" as const, key: cm.key, optional: cm.optional ?? false }));
    }
    for (const ef of ctr.envFrom ?? []) {
      if (ef.secretRef) add("Secret", ef.secretRef.name, { container: ctr.name, via: "envFrom", optional: ef.secretRef.optional ?? false });
      if (ef.configMapRef) add("ConfigMap", ef.configMapRef.name, { container: ctr.name, via: "envFrom", optional: ef.configMapRef.optional ?? false });
    }
  }
  for (const v of spec?.volumes ?? []) {
    if (v.secret) add("Secret", v.secret.secretName, { via: "volume", optional: v.secret.optional ?? false });
    if (v.configMap) {
      const optional = v.configMap.optional ?? false;
      if (v.configMap.items?.length) for (const it of v.configMap.items) add("ConfigMap", v.configMap.name, { via: "volume", key: it.key, optional });
      else add("ConfigMap", v.configMap.name, { via: "volume", optional });
    }
    for (const src of v.projected?.sources ?? []) {
      if (src.secret) add("Secret", src.secret.name, { via: "volume", optional: src.secret.optional ?? false });
      if (src.configMap && !isServiceAccountCa(v.name, src.configMap.name)) add("ConfigMap", src.configMap.name, { via: "volume", optional: src.configMap.optional ?? false });
    }
  }
  for (const ips of spec?.imagePullSecrets ?? []) add("Secret", ips.name, { via: "imagePullSecret", optional: false });
}

/**
 * The cluster CA bundle Kubernetes (>= 1.21) mounts into every pod through the projected
 * `kube-api-access-*` volume the ServiceAccount admission controller adds. It is not app
 * configuration: counting it made every pod look like it "mounts a ConfigMap" (lowering the
 * probe rules' confidence) and spent a ConfigMap read on it. A pod that mounts kube-root-ca.crt
 * through a volume of its own is still recorded.
 */
function isServiceAccountCa(volumeName: string | undefined, configMapName: string | undefined): boolean {
  return (volumeName ?? "").startsWith("kube-api-access-") && configMapName === "kube-root-ca.crt";
}

async function collectReferences(c: Collection, deps: CollectDeps): Promise<void> {
  const ns = c.target.namespace;
  const refs = [...c.refs.values()].sort((a, b) => `${a.refKind}/${a.name}`.localeCompare(`${b.refKind}/${b.name}`));
  let configMapsRead = 0;
  for (const ref of refs) {
    let exists: boolean | null = null;
    let missingKeys: string[] = [];
    // Secrets are never read, not even to check existence: `get secrets` would expose `data`
    // (CLAUDE.md constraint 2). A missing Secret shows up in container state and events instead.
    if (ref.refKind === "ConfigMap" && configMapsRead < MAX_CONFIGMAPS) {
      configMapsRead++;
      const res = await c.call(`get configmap ${ref.name}`, { verb: "get", resource: "configmaps", namespace: ns, name: ref.name }, (signal) =>
        deps.reader.getConfigMap(ns, ref.name, signal),
      );
      if (res.ok) {
        exists = true;
        const present = new Set([...Object.keys(res.value.data ?? {}), ...Object.keys(res.value.binaryData ?? {})]);
        missingKeys = [...ref.keys].filter((k) => !present.has(k)).sort();
        addConfigMap(c, res.value);
      } else if (res.status === 404) {
        exists = false;
      }
    }
    const keys = ref.keys.size ? ` keys ${[...ref.keys].sort().join(", ")}` : "";
    const state = exists === null ? "" : exists ? (missingKeys.length ? `; exists but lacks ${missingKeys.join(", ")}` : "; exists") : "; does NOT exist";
    c.add({
      id: `ev:ref:${ref.refKind.toLowerCase()}:${ref.name}`,
      kind: "reference",
      summary: `Pod spec references ${ref.refKind} ${ref.name}${keys}${state}${ref.refKind === "Secret" ? " (Secrets are not read)" : ""}`,
      data: { refKind: ref.refKind, name: ref.name, exists, missingKeys, usedBy: ref.usedBy },
    });
  }
}

function addConfigMap(c: Collection, cm: V1ConfigMap): void {
  const name = cm.metadata?.name ?? "";
  const data: Record<string, string> = {};
  const truncatedKeys: string[] = [];
  const entries = [
    ...Object.entries(cm.data ?? {}).map(([k, v]) => ({ k, v, binary: false })),
    ...Object.entries(cm.binaryData ?? {}).map(([k, v]) => ({ k, v, binary: true })),
  ].sort((a, b) => a.k.localeCompare(b.k));
  entries.forEach(({ k, v, binary }, i) => {
    // Keys past the cap are listed as truncated, not silently dropped.
    if (i >= CONFIGMAP_MAX_KEYS) {
      truncatedKeys.push(k);
      return;
    }
    if (binary) {
      data[k] = `<binary, ${v.length} base64 chars>`;
      return;
    }
    if (v.length > CONFIGMAP_VALUE_LIMIT) truncatedKeys.push(k);
    data[k] = v.slice(0, CONFIGMAP_VALUE_LIMIT);
  });
  c.add({
    id: `ev:configmap:${name}`,
    kind: "configmap",
    summary: `ConfigMap ${name} has keys: ${Object.keys(data).join(", ") || "(none)"}`,
    data: { name, data, truncatedKeys },
  });
}

// ---- quotas ------------------------------------------------------------------------------------------

async function collectQuotas(c: Collection, deps: CollectDeps): Promise<void> {
  const ns = c.target.namespace;
  const res = await c.call("list resourcequotas", { verb: "list", resource: "resourcequotas", namespace: ns }, (signal) => deps.reader.listResourceQuotas(ns, signal));
  if (!res.ok) return;
  for (const q of res.value) {
    const d = map.quotaData(q);
    c.add({ id: `ev:quota:${d.name}`, kind: "quota", summary: map.quotaSummary(d), data: d });
  }
}
