# 2. Data model

All data shapes are Zod schemas in [`src/types.ts`](../../src/types.ts) (and the target in
[`src/target.ts`](../../src/target.ts)). Data from Kubernetes, from the LLM and from HTTP is parsed
with these schemas before it is used. TypeScript types are derived from the schemas with
`z.infer`, so the types and the run-time checks cannot drift apart.

## The big picture

```mermaid
flowchart LR
  subgraph In["Input"]
    TT["TriageTarget<br/>kind · namespace · name"]
  end
  subgraph Evidence["Evidence"]
    EB["EvidenceBundle<br/>schemaVersion · target · collectedAt<br/>durationMs · items · redaction"]
    EI["EvidenceItem × N<br/>id · kind · summary · data"]
    RB["RedactedEvidenceBundle<br/>(type brand)"]
  end
  subgraph Reasoning["Reasoning"]
    F["Finding<br/>rootCause · summary · confidence<br/>claims · suggestedFix"]
    CL["Claim<br/>text · evidenceIds"]
    VF["VerifiedFinding<br/>≥ 1 cited claim · fixWarning?"]
  end
  subgraph Out["Output"]
    R["Report"]
  end
  TT --> EB
  EB --> EI
  EB -- "redactBundle()" --> RB
  RB -- "rules / agent" --> F
  F --> CL
  CL -. "evidenceIds point to" .-> EI
  F -- "verifyFinding()" --> VF
  VF --> R
  EI -- "cited items only" --> R
```

## Triage target

[`TriageTargetSchema`](../../src/target.ts) is `{ kind: "pod" | "deployment", namespace, name }`,
with names checked against Kubernetes naming rules. `parseTarget()` turns the text form into it:

| Text form | Parsed |
|-----------|--------|
| `shop/web-7d9f-abc12` | `{ kind: "pod", namespace: "shop", name: "web-7d9f-abc12" }` |
| `shop/deployment/web` | `{ kind: "deployment", namespace: "shop", name: "web" }` |

## Evidence items

Every fact kubetriage knows is an `EvidenceItem`:

```ts
{ id: "ev:<kind>:<key>", kind: "<one of 13 kinds>", summary: "one line for humans and the LLM", data: { ... } }
```

`EvidenceItemSchema` is a discriminated union on `kind`. Each kind has a strict `data` shape
(unknown fields are rejected).

```mermaid
classDiagram
  direction LR
  class EvidenceItem {
    id: ev:kind:key
    kind
    summary: string
    data
  }
  EvidenceItem <|-- pod
  EvidenceItem <|-- container
  EvidenceItem <|-- event
  EvidenceItem <|-- log
  EvidenceItem <|-- replicaset
  EvidenceItem <|-- deployment
  EvidenceItem <|-- node
  EvidenceItem <|-- quota
  EvidenceItem <|-- reference
  EvidenceItem <|-- configmap
  EvidenceItem <|-- missing_permission
  EvidenceItem <|-- not_found
  EvidenceItem <|-- collection_error
  class pod {
    namespace, name, phase, reason, message
    nodeName, startTime, createdAt
    deletionRequested, owner, qosClass
    restartPolicy, nodeSelector, tolerations
    conditions[]
  }
  class container {
    pod, name, init, image, ready, started
    restartCount, state, lastState
    requests, limits, ports[]
    readinessProbe, livenessProbe, startupProbe
    command[], env[], envFrom[]
  }
  class event {
    type, reason, message, count
    involvedObject, source
    firstTimestamp, lastTimestamp
  }
  class log {
    pod, container, previous
    text, lineCount, truncated
  }
  class replicaset {
    name, revision, changeCause, owner, createdAt
    replicas, readyReplicas, availableReplicas, images[]
  }
  class deployment {
    name, revision, changeCause, replicas
    updated/ready/available/unavailableReplicas
    strategy, progressDeadlineSeconds, images[], conditions[]
  }
  class node {
    name, unschedulable, conditions[]
    capacity, allocatable, taints[], labels
  }
  class quota {
    name, hard, used
  }
  class reference {
    refKind Secret|ConfigMap, name
    exists: true|false|null
    missingKeys[], usedBy[]
  }
  class configmap {
    name, data (≤30 keys, ≤4 KB each)
    truncatedKeys[]
  }
  class missing_permission {
    verb, resource, namespace, name, message
  }
  class not_found {
    kind, namespace, name
  }
  class collection_error {
    step, message, status
  }
```

(Mermaid class names cannot contain `-`; the real kinds are `missing-permission`, `not-found`
and `collection-error`.)

### Evidence ids

Ids are stable and readable, so a claim like "the container was OOM-killed [ev:container:web-1/app]"
can be checked by a person as well as by code. The pattern is `^ev:[a-z-]+:\S+$`
(`EvidenceIdSchema`).

| Kind | Id format | Example |
|------|-----------|---------|
| pod | `ev:pod:<pod>` | `ev:pod:web-7d9f-abc12` |
| container | `ev:container:<pod>/<container>` | `ev:container:web-7d9f-abc12/app` |
| event | `ev:event:<n>` (1 = oldest of the last 100) | `ev:event:7` |
| log | `ev:log:<pod>/<container>:current\|previous` | `ev:log:web-1/app:previous` |
| replicaset | `ev:replicaset:<name>` | `ev:replicaset:web-7d9f` |
| deployment | `ev:deployment:<name>` | `ev:deployment:web` |
| node | `ev:node:<name>` | `ev:node:docker-desktop` |
| quota | `ev:quota:<name>` | `ev:quota:compute` |
| reference | `ev:ref:secret\|configmap:<name>` | `ev:ref:secret:db-creds` |
| configmap | `ev:configmap:<name>` | `ev:configmap:gateway-config` |
| missing-permission | `ev:rbac:<verb>:<resource>[:<ns>]` | `ev:rbac:get:configmaps:shop` |
| not-found | `ev:notfound:pod\|deployment:<name>` | `ev:notfound:pod:web-1` |
| collection-error | `ev:error:<n>` | `ev:error:1` |
| agent-fetched event | `ev:event:a<n>` | `ev:event:a3` |
| agent-fetched newer copy of a known item | `<id>@a<n>` | `ev:log:web-1/app:current@a2` |

The last two rows come from the agent's tools ([chapter 7](07-llm-and-agent.md#how-fetched-evidence-gets-ids)).

### Reference items and Secrets

A `reference` records that a pod *uses* a Secret or ConfigMap (through env, envFrom, a volume or
an imagePullSecret), not what is in it:

- For a **Secret**, `exists` is always `null`. kubetriage never reads Secrets. Missing Secrets
  are found from kubelet events instead ([missing-secret rule](06-rules.md#missing-secret)).
- For a **ConfigMap**, `exists` is `true` or `false`, and `missingKeys` lists referenced keys that
  are absent. Existing ConfigMaps also produce a `configmap` item with their (redacted,
  size-capped) values, so a rule or the LLM can see a configuration mistake.

## The bundle

```ts
EvidenceBundle = {
  schemaVersion: 1,
  target: TriageTarget,
  collectedAt: ISO time,
  durationMs: number,
  items: EvidenceItem[],          // duplicate ids are rejected by the schema
  redaction: { applied: boolean, counts: { jwt: 1, "env-secret": 2, ... } },
}
```

`RedactedEvidenceBundle` is the same shape with a compile-time brand. Only `redactBundle()`
(and `loadRedactedBundle()`, which redacts a bundle read from a file) can produce one. Rules, the
agent and the LLM layer accept only the branded type, so passing un-redacted evidence to them is
a type error.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> EvidenceBundle: collect()
  EvidenceBundle --> RedactedEvidenceBundle: redactBundle()
  RedactedEvidenceBundle --> RedactedEvidenceBundle: agent tools add items (also redacted)
  RedactedEvidenceBundle --> [*]: rules · agent · report
```

## Findings and claims

```mermaid
classDiagram
  direction LR
  class Claim {
    text: string
    evidenceIds: EvidenceId[]
  }
  class CitedClaim {
    evidenceIds: at least 1
  }
  class Finding {
    rootCause: kebab-case
    summary: string
    confidence: 0..1
    claims: Claim[]
    suggestedFix?: string
  }
  class VerifiedFinding {
    claims: CitedClaim[] at least 1
    fixWarning?: string
  }
  Claim <|-- CitedClaim
  Finding <|-- VerifiedFinding
  Finding "1" o-- "*" Claim
  VerifiedFinding "1" o-- "1..*" CitedClaim
```

- A **Finding** is what a rule or the agent proposes.
- A **VerifiedFinding** is what the verifier lets through: every claim cites at least one
  evidence id that exists. `fixWarning` is set when the suggested fix looks risky
  ([fix guard](08-verify-and-report.md#fix-guard)).
- `rootCause` must be kebab-case (`RootCauseSchema`). Rules use their own name; the agent picks
  from a list of labels or coins a new kebab-case one.

## The report

`ReportSchema` is the output of every run. Both renderers (markdown and JSON) take it, and the
JSON renderer validates it again before it leaves.

```mermaid
classDiagram
  direction TB
  class Report {
    schemaVersion: 1
    traceId
    target: TriageTarget
    generatedAt
    path: rules | llm | fallback
    threshold
    finding: VerifiedFinding | null
    alternatives: VerifiedFinding[] max 2
    droppedClaims: DroppedClaim[]
    downgraded: Downgrade[]
    flags: llm_unavailable | budget_exhausted | ambiguous
    missingPermissions[]
    evidence: EvidenceItem[] (cited only)
    llm: LlmInfo | null
    usage: inputTokens, outputTokens, costUsd
    durationMs
  }
  class DroppedClaim {
    kind: claim | finding | citation
    rootCause
    text
    reason
  }
  class Downgrade {
    rootCause
    from
    to
    reason
  }
  class LlmInfo {
    provider
    model
    steps
    calls
    outcome: ok | fallback
    reason?
    message?
  }
  Report o-- DroppedClaim
  Report o-- Downgrade
  Report o-- LlmInfo
```

| Field | Meaning |
|-------|---------|
| `path` | Which stage produced the answer: `rules`, `llm` or `fallback` |
| `threshold` | Confidence a rule needs to answer without the LLM (default 0.8) |
| `finding` | The answer, or `null` when nothing matched and the LLM did not answer |
| `alternatives` | Up to 2 other plausible causes |
| `droppedClaims` | What the verifier removed and why: a whole claim, a whole finding, or one bad citation |
| `downgraded` | Findings whose confidence was lowered because claims were dropped |
| `flags` | `ambiguous` (no finding, below threshold, or a rules tie); `llm_unavailable`; `budget_exhausted` |
| `missingPermissions` | RBAC denials met while collecting, as `{verb, resource, namespace}` |
| `evidence` | Only the evidence items that some claim cites |
| `llm` | `null` when the LLM was not used; otherwise provider, model, steps, calls, outcome |
| `usage` | Input tokens (uncached + cache read + cache write), output tokens, estimated USD |
