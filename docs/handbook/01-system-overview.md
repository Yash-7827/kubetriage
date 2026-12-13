# 1. System overview

## What kubetriage does

Given a failing workload (a pod, or a deployment), kubetriage answers *why it is failing*:

- a **root cause** (a short kebab-case label such as `oom-killed`);
- the **evidence** behind it, where every claim cites the ids of the evidence it rests on;
- a **confidence** between 0 and 1;
- a **suggested fix**: text for a human, never executed;
- the run's **cost**: tokens, dollars and duration.

It is read-only. It never changes the cluster and never reads the contents of a Secret.

## Context diagram

```mermaid
flowchart LR
  oncall(["On-call engineer"])
  am(["Alertmanager"])
  ci(["CI / scripts"])

  subgraph kt["kubetriage"]
    cli["CLI<br/>src/cli.ts"]
    srv["HTTP server<br/>src/server.ts"]
    core["triage pipeline<br/>src/triage.ts"]
  end

  k8s[("Kubernetes API server<br/>read-only: get, list, pods/log")]
  llm[("Claude API<br/>or Amazon Bedrock")]

  oncall -- "kubetriage ns/pod" --> cli
  oncall -- "POST /triage" --> srv
  am -- "POST /webhook/alertmanager" --> srv
  ci -- "POST /triage, GET /reports/:id" --> srv
  cli --> core
  srv --> core
  core -- "GET / LIST only" --> k8s
  core -. "only when the rules are unsure;<br/>redacted evidence; budgeted" .-> llm
```

## The pipeline

Every run, from the CLI or the server, goes through the same six stages in
[`triage()`](../../src/triage.ts).

```mermaid
flowchart LR
  T["Target<br/>ns/pod or ns/deployment/name"] --> C
  C["1 Collect<br/>collector/"] -->|EvidenceBundle| R
  R["2 Redact<br/>redact/"] -->|RedactedEvidenceBundle| RU
  RU["3 Rules<br/>rules/"] -->|confident| V
  RU -->|ambiguous| A
  A["4 Agent<br/>agent/ + llm/"] -->|ok| V
  A -->|"fallback:<br/>error, timeout, budget"| V
  V["5 Verify<br/>verify/"] --> RE
  RE["6 Report<br/>report/"] --> OUT["Markdown or JSON"]
```

| Stage | Module | Input | Output | Can fail? |
|-------|--------|-------|--------|-----------|
| 1 Collect | [`collector/`](../../src/collector/index.ts) | target, `ClusterReader`, `LogSource` | `EvidenceBundle` | No. RBAC denials, 404s, API errors and the deadline become evidence items. Only a missing kubeconfig is fatal (before the run). |
| 2 Redact | [`redact/`](../../src/redact/bundle.ts) | `EvidenceBundle` | `RedactedEvidenceBundle` (type brand) | No (pure). |
| 3 Rules | [`rules/`](../../src/rules/engine.ts) | redacted bundle, threshold | `EngineOutcome`: confident or ambiguous | No. A throwing rule is recorded and skipped. |
| 4 Agent | [`agent/`](../../src/agent/index.ts) | redacted bundle, rule hints | `AgentOutcome`: ok or fallback | No. Every failure is a `fallback` outcome. |
| 5 Verify | [`verify/`](../../src/verify/index.ts) | finding + alternatives, known ids | verified findings, dropped claims, downgrades | No (pure). |
| 6 Report | [`report/`](../../src/report/) | `Report` | markdown or JSON | No (the report is schema-validated). |

**Path** names which answer the report gives:

- `rules`: the rules were confident.
- `llm`: the rules were unsure and the agent answered.
- `fallback`: the rules were unsure, the agent could not answer, and the report gives the rules'
  best guess with a flag.

## Module dependency diagram

Arrows point from a module to the modules it imports. The graph has no cycles. Rules,
redaction, verification and rendering are pure and do no I/O.

```mermaid
flowchart TD
  cli["cli.ts"] --> triage
  server["server.ts"] --> triage
  cli --> report
  server --> report
  triage["triage.ts"] --> collector
  triage --> redact
  triage --> rules
  triage --> agent
  triage --> verify
  triage --> llm
  agent["agent/"] --> llm["llm/"]
  agent --> collectorMap["collector/map.ts"]
  agent --> redact
  agent --> verify
  collector["collector/"] --> logsource["logsource/"]
  collector --> collectorMap
  rules["rules/ (pure)"] --> types
  redact["redact/ (pure)"] --> types
  verify["verify/ (pure)"] --> types
  report["report/ (pure)"] --> types
  collector --> types["types.ts (Zod schemas)"]
  collector --> k8s[["@kubernetes/client-node"]]
  llm --> sdk[["@anthropic-ai/sdk · bedrock-sdk"]]
  server --> fastify[["fastify"]]
```

## One run end to end

A deployment whose rules are not confident (scenario 12: a ConfigMap change makes the liveness
probe fail).

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant CLI as cli.ts
  participant T as triage.ts
  participant C as collector
  participant K as Kubernetes API
  participant RD as redact
  participant RU as rules
  participant AG as agent
  participant L as LLM provider
  participant V as verify
  participant RP as report

  U->>CLI: kubetriage kt-12/deployment/gateway
  CLI->>T: triage(target, deps, opts)
  T->>C: collect(target)
  C->>K: get deployment, list replicasets, list pods
  C->>K: get pod logs (current, previous), list events
  C->>K: get configmaps, list resourcequotas, get node
  K-->>C: objects (403/404 become evidence)
  C-->>T: EvidenceBundle (items with ids)
  T->>RD: redactBundle(bundle)
  RD-->>T: RedactedEvidenceBundle
  T->>RU: runRules(bundle, threshold 0.8)
  RU-->>T: ambiguous (liveness-restart 0.6)
  T->>AG: runAgent(bundle, hints)
  loop at most 6 steps, within token, cost and time budgets
    AG->>L: complete(system, messages, tools, maxTokens, timeout)
    L-->>AG: tool_use get_logs / get_events / ...
    AG->>K: read-only tool call (target namespace only)
    AG->>RD: redact fetched items
  end
  L-->>AG: submit_finding(rootCause, claims with ids)
  AG->>V: checkSubmission (ids must exist)
  AG-->>T: ok: config-error-causes-probe-failure
  T->>V: verifyFindings(chosen, all evidence)
  T-->>CLI: Report (schema-validated)
  CLI->>RP: render(report, markdown)
  RP-->>U: root cause, claims, evidence, fix, cost
```

## Where the guarantees live

| Guarantee | Where | Chapter |
|-----------|-------|---------|
| Read-only | `ClusterReader` has only get/list methods; RBAC has only get/list/watch verbs | [4](04-collector.md), [11](11-deployment.md), [13](13-security-model.md) |
| No Secret data | References record Secret names only; no `getSecret` exists | [4](04-collector.md) |
| Redact before rules and LLM | `RedactedEvidenceBundle` brand; agent tool output is redacted too | [5](05-redaction.md) |
| Every claim cites evidence | `claim()` in rules; `checkSubmission` in the agent; `verifyFindings` on every path | [6](06-rules.md), [8](08-verify-and-report.md) |
| Budgeted LLM | step, token, cost, deadline and per-call limits; every failure falls back | [7](07-llm-and-agent.md) |
