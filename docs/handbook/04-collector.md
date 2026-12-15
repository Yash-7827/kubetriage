# 4. Collector

The collector turns a target into an `EvidenceBundle` by reading the Kubernetes API. It never
writes, never reads Secrets, and never fails because of what it finds: permission denials,
missing objects, API errors and the deadline all become evidence items that the rules, the LLM
and the reader can see.

| File | Role |
|------|------|
| [`src/collector/index.ts`](../../src/collector/index.ts) | `collect()`, the `Collection` class, and the pod, deployment, reference and quota collectors |
| [`src/collector/kube.ts`](../../src/collector/kube.ts) | `ClusterReader` interface, `REQUIRED_PERMISSIONS`, `createClusterReader()` |
| [`src/collector/map.ts`](../../src/collector/map.ts) | Pure mappers from client-node objects to evidence `data` and summaries |
| [`src/collector/kubeconfig.ts`](../../src/collector/kubeconfig.ts) | Context selection ([chapter 3](03-entry-points.md#kubeconfig-loading)) |
| [`src/logsource/`](../../src/logsource/) | `LogSource` interface and its Kubernetes implementation |

## Block diagram

```mermaid
flowchart LR
  subgraph collect["collect(target, deps, opts)"]
    direction TB
    COL["Collection<br/>items · ids · events · refs<br/>deadline · skipped · perms"]
    POD["collectPod"]
    DEP["collectDeployment"]
    OWN["collectOwnerChain /<br/>collectGonePodOwner"]
    REF["collectReferences"]
    QUO["collectQuotas"]
    FIN["Collection.finish()<br/>number events, deadline note"]
  end
  subgraph read["Read-only interfaces"]
    CR["ClusterReader<br/>get/list only"]
    LS["LogSource.tail()"]
  end
  K8S[("Kubernetes API")]
  MAP["map.ts<br/>pure mappers"]
  POD & DEP & OWN & REF & QUO -- "c.call(step, perm, fn)" --> COL
  COL --> CR & LS
  CR & LS --> K8S
  POD & DEP & OWN & REF & QUO --> MAP
  FIN --> BUNDLE["EvidenceBundle<br/>(Zod-validated)"]
```

## The read-only interface

`ClusterReader` is the only way the collector and the agent's tools reach the cluster. It has no
create, update, patch, delete, exec or Secret methods, so write access cannot be added by
accident: it would need a new method on this interface, which review and
[`test/readonly.test.ts`](../../test/readonly.test.ts) would catch.

```mermaid
classDiagram
  class ClusterReader {
    <<interface>>
    getPod(ns, name, signal)
    listPods(ns, labelSelector, signal)
    listEvents(ns, fieldSelector, signal)
    getReplicaSet(ns, name, signal)
    listReplicaSets(ns, labelSelector, signal)
    getDeployment(ns, name, signal)
    getNode(name, signal)
    listNodes(limit, signal)
    listResourceQuotas(ns, signal)
    getConfigMap(ns, name, signal)
  }
  class LogSource {
    <<interface>>
    tail(namespace, pod, container, previous, tailLines, limitBytes, signal)
  }
  class K8sLogSource {
    readNamespacedPodLog
  }
  LogSource <|.. K8sLogSource
  class createClusterReader {
    returns reader and logs
  }
  createClusterReader ..> ClusterReader
  createClusterReader ..> K8sLogSource
```

`createClusterReader(kc)` builds both from one `KubeConfig`. Each request gets the caller's
`AbortSignal` through a client-node middleware (`withSignal`), so a deadline aborts the HTTP
request itself, not only the promise. List calls are capped at 200 objects (`LIST_LIMIT`).

`REQUIRED_PERMISSIONS` in `kube.ts` lists every verb and resource the collector uses. The Helm
chart and `deploy/rbac.yaml` are tested against it ([chapter 11](11-deployment.md)).

| Resource | Verbs | Scope |
|----------|-------|-------|
| pods | get, list | namespace |
| pods/log | get | namespace |
| events | list | namespace |
| replicasets | get, list | namespace |
| deployments | get | namespace |
| resourcequotas | list | namespace |
| configmaps | get | namespace (granted per namespace) |
| nodes | get, list | cluster |

## Top-level flow

```mermaid
flowchart TD
  S["collect(target)"] --> K{"target.kind"}
  K -- pod --> GP["get pod"]
  GP -- ok --> CP["collectPod(pod)"] --> CO["collectOwnerChain(pod)<br/>ReplicaSet → Deployment"]
  GP -- 404 --> NF1["add not-found item<br/>ev:notfound:pod:name"] --> PE1["pod events"] --> GONE["collectGonePodOwner<br/>RS name = pod name minus last '-' part"]
  GP -- "403 / error" --> PE2["pod events only<br/>(denial already recorded)"]
  K -- deployment --> GD["get deployment"]
  GD -- ok --> CD["collectDeployment(dep)"]
  GD -- 404 --> NF2["add not-found item<br/>ev:notfound:deployment:name"]
  CO & GONE & PE2 & CD & NF2 --> REF["collectReferences()"]
  REF --> Q["collectQuotas()"]
  Q --> F["finish(): events → ev:event:1..N,<br/>deadline note"]
  F --> P["EvidenceBundleSchema.parse(...)"]
```

## Every read goes through `Collection.call()`

`call(step, perm, fn)` wraps each API read. It enforces the deadline, and it decides what an
error becomes. Callers only look at `{ ok, value }` or `{ ok: false, status }`.

```mermaid
flowchart TD
  A["c.call(step, perm, fn)"] --> B{"deadline passed?"}
  B -- yes --> SK["skipped.push(step)<br/>return ok:false"]
  B -- no --> C["AbortController with<br/>timer = time remaining"]
  C --> D["race fn(signal) against abort"]
  D -- value --> OK["return ok:true, value"]
  D -- "aborted by deadline" --> SK
  D -- error --> E{"HTTP status"}
  E -- 403 --> MP["missing-permission item<br/>ev:rbac:verb:resource[:ns]<br/>(once per verb/resource/ns)"]
  E -- 404 --> NF["return ok:false, 404<br/>(no evidence; caller decides)"]
  E -- other --> CE["collection-error item<br/>ev:error:n"]
```

The deadline (`--timeout`, default 15 s) is a single absolute time for the whole collection. Reads
that would start after it are skipped, and `finish()` adds one `collection-error` item listing the
skipped steps, so the report shows that the evidence is incomplete.

## Pod collection

```mermaid
flowchart TD
  P["collectPod(pod)"] --> A["add ev:pod:name"]
  A --> L["for each init + app container"]
  L --> C1["add ev:container:pod/name"]
  C1 --> I{"init container that<br/>exited 0, never restarted?"}
  I -- yes --> L
  I -- no --> R{"state running<br/>or terminated?"}
  R -- yes --> CL["read current log<br/>ev:log:pod/ctr:current"]
  R -- no --> LS
  CL --> LS{"lastState<br/>terminated?"}
  LS -- yes --> PL["read previous log<br/>ev:log:pod/ctr:previous"]
  LS -- no --> L
  PL --> L
  L -- done --> EV["pod events<br/>(involvedObject.kind=Pod)"]
  EV --> RF["record Secret/ConfigMap references"]
  RF --> N{"spec.nodeName?"}
  N -- yes --> GN["get node → ev:node:name"]
  N -- "no (unscheduled)" --> LN["list up to 10 nodes<br/>(capacity, taints, labels)"]
```

- **Logs:** a never-started container has no log (the API answers 400), so logs are read only for
  running or terminated containers. `LogSource.tail` asks for the last 200 lines and at most
  32 KiB, and `capLog()` enforces the same caps on the client, keeping the newest lines.
- **Nodes:** each node is read once per run. An unscheduled pod has no node, so the collector
  lists up to 10 nodes instead: the [unschedulable rule](06-rules.md#unschedulable) compares
  requests with their allocatable resources, taints and labels.

## Deployment collection

```mermaid
flowchart TD
  D["collectDeployment(dep)"] --> A["add ev:deployment:name"]
  A --> E1["deployment events"]
  E1 --> RH["rolloutHistory: list ReplicaSets by selector,<br/>keep those owned by this deployment (uid)"]
  RH --> E2["events of the 2 newest ReplicaSets<br/>(FailedCreate: quota, admission)"]
  E2 --> LP["list pods by selector,<br/>keep those owned by these ReplicaSets"]
  LP --> RK["rank: not ready ×1e6 + revision ×1e3 + restarts"]
  RK --> TOP["collectPod for the top 3"]
  TOP --> Z{"any pods?"}
  Z -- no --> T["record references from the pod template"]
```

Ranking chooses the pods most likely to show the failure: pods that are not ready, from the
newest revision, with the most restarts. The [bad-rollout rule](06-rules.md#bad-rollout) relies on
the ReplicaSets (with revision, readiness and images) that `rolloutHistory` adds.

## References: Secrets and ConfigMaps

While collecting pods, `collectPodReferences` records every Secret and ConfigMap the pod spec uses:

| Source in the pod spec | Recorded as |
|------------------------|-------------|
| `env[].valueFrom.secretKeyRef` / `configMapKeyRef` | reference with key, via `env` |
| `envFrom[].secretRef` / `configMapRef` | reference, via `envFrom` |
| `volumes[].secret` / `configMap` (with `items` keys) / `projected` sources | reference, via `volume` |
| `imagePullSecrets[]` | Secret reference, via `imagePullSecret` |

The service-account CA ConfigMap that Kubernetes injects into every pod (`kube-root-ca.crt` in a
`kube-api-access-*` volume) is skipped: it is never the cause, and reading it would need extra
RBAC.

```mermaid
flowchart TD
  R["collectReferences()"] --> L["for each reference (sorted)"]
  L --> K{"refKind"}
  K -- Secret --> S["exists = null<br/>(never read, not even to check existence)"]
  K -- ConfigMap --> N{"fewer than 5<br/>ConfigMaps read?"}
  N -- no --> U["exists = null"]
  N -- yes --> G["get configmap"]
  G -- ok --> E["exists = true<br/>missingKeys = referenced keys not in data/binaryData<br/>add ev:configmap:name (redacted later,<br/>values ≤ 4 KB, ≤ 30 keys)"]
  G -- 404 --> F["exists = false"]
  G -- 403 --> D["exists = null<br/>+ missing-permission item"]
  S & U & E & F & D --> A["add ev:ref:secret|configmap:name"]
```

Why Secrets are not checked even for existence: `get secrets` returns the `data` field, and
constraint 2 forbids reading it. A missing Secret shows up anyway, in the container's waiting
message and in kubelet events (`CreateContainerConfigError`, `FailedMount`), which the
[missing-secret rule](06-rules.md#missing-secret) reads.

## Quotas and events

- `collectQuotas` lists the namespace's ResourceQuotas (`ev:quota:name`, hard and used).
- Events from every object read are collected into a map keyed by uid (so duplicates merge),
  sorted oldest first at `finish()`, and the newest 100 are numbered `ev:event:1..N`. Numbering
  at the end makes ids deterministic for the same cluster state.

## Mappers

[`map.ts`](../../src/collector/map.ts) converts client-node objects to the strict `data` shapes of
[chapter 2](02-data-model.md). Points worth knowing:

- **Probes** are flattened to a handler string: `httpGet :8080/healthz`, `tcpSocket :5432`,
  `exec cat /tmp/ready`, `grpc :9090`, plus delays, period and failure threshold.
- **Env vars** keep `value` for literal values (redacted later) and `from` for references
  (`secretKeyRef db-creds/password`), never the referenced value.
- `controllerOwner` picks the owner with `controller: true`. `selectorString` builds a label
  selector from `matchLabels` only.
- Revision and change cause come from the `deployment.kubernetes.io/revision` and
  `kubernetes.io/change-cause` annotations.
