# kubetriage — Statement of Work

Dec 9, 2026 · @Yash Sharma

Build at Damco Challenge (Engineer track) · AI Engineer (Forward Deployed)

## 1. Summary

**kubetriage** is an agentic incident-triage service for Kubernetes. When a workload fails, it gathers cluster evidence through the Kubernetes API, applies deterministic rules for known failure patterns, and calls an LLM agent only when the rules can't decide. It returns a root-cause report with cited evidence, a confidence level, a suggested fix and the run's cost. It is **read-only and suggest-only**: it never changes the cluster. Because it talks only to the Kubernetes API, the same code runs on GKE, EKS, AKS, Docker Desktop and `kind`.

## 2. Problem statement

- When a pod fails, the on-call engineer runs the same sequence of commands: `get pods`, `describe`, `get events`, `logs --previous`, `rollout history`, and checks node pressure and quotas.
- Getting to a cause takes 15–30 minutes, even though most incidents fall into a small set of known patterns (OOMKilled, bad image tag, missing Secret/ConfigMap, failing probe, unschedulable, bad rollout).
- The commands are always the same, but connecting what they show still takes judgement. A plain script can't do that correlation, and handing an LLM raw prod logs with write access is not acceptable to a security review.
- **Personal context:** this comes from production GKE platform work (cluster management, MongoDB replica set, API gateway, RBAC) across multiple client clusters.

## 3. Objectives

1. Cut time-to-likely-cause for common pod failures from minutes to under 60 seconds.
2. Make every claim in a report traceable to a collected fact, with no uncited conclusions.
3. Keep LLM cost bounded and visible for each triage.
4. Run unchanged on any conformant Kubernetes cluster.
5. Show agent-directed ("compound") engineering: the repo contains the instructions, subagents and evals used to build and extend it.

## 4. Scope

### In scope (v1)

- Triage of a single pod, Deployment or namespace on request
- Inputs: CLI (`kubetriage ns/pod`) and an HTTP endpoint that accepts Alertmanager webhooks
- Evidence collector: pod status, container states, events, current and previous logs (tail), owner Deployment/ReplicaSet, rollout history, node conditions, resource quotas
- Redaction of secrets, tokens and PII before any LLM call
- Deterministic rule engine for the 8 core failure patterns
- LLM agent with read-only tools, a step limit and a token budget
- Verifier that drops claims without evidence
- Output: Markdown and JSON report, including cost and latency
- Provider-agnostic LLM layer: Anthropic as default, an AWS Bedrock adapter
- Eval suite of 12 broken scenarios, run locally on Docker Desktop Kubernetes and in CI on `kind`
- Docker image, Helm chart, read-only RBAC manifests
- Structured logging, plus token and cost metrics for each run

### Out of scope (v1), stated on purpose

- Auto-remediation or any write to the cluster
- Web UI
- Multi-cluster fan-out
- Prometheus/metrics analysis
- Cloud-native log backends (Cloud Logging, CloudWatch, Azure Monitor): only the `LogSource` interface ships
- Slack/Teams posting

## 5. Architecture

```
Alertmanager webhook ─┐
CLI ──────────────────┴─► API (Node/TS, Fastify)
                             │
   1. Collector ─── K8s API via read-only ServiceAccount
                             │
   2. Redactor ──── regex + entropy rules; secrets never leave
                             │
   3. Rule engine ─ deterministic matchers → confidence score
          │ confident                 │ ambiguous
          │              4. LLM agent (tools, max steps, token cap)
          └───────────┬───────────────┘
   5. Verifier ──── each claim must reference an evidence ID
                             │
   6. Reporter ──── Markdown / JSON + cost, latency, path taken
```

**Components**

| Component | Responsibility | Key design point |
| --- | --- | --- |
| Collector | Fetches a typed `EvidenceBundle` | Each fact gets a stable ID (e.g. `ev:event:12`) |
| Redactor | Strips sensitive values | Runs before rules *and* the LLM; tested on its own |
| Rule engine | Pattern matchers | Pure functions, unit-tested, no cost |
| LLM agent | Resolves ambiguous cases | Read-only tools; step limit; budget cap |
| Verifier | Checks claims against evidence | Drops or downgrades uncited claims |
| LLM provider layer | Anthropic and Bedrock | One interface; provider set by config |
| LogSource | Pluggable log backend | v1 = K8s API logs only |

## 6. Functional requirements

| ID | Requirement |
| --- | --- |
| FR-1 | Accept a target as `namespace/pod`, `namespace/deployment/name` or an Alertmanager payload |
| FR-2 | Collect an evidence bundle within a configurable time limit |
| FR-3 | Redact secrets and tokens before any data leaves the process |
| FR-4 | Classify the failure with the rules and return a confidence score |
| FR-5 | Escalate to the LLM agent only when rule confidence is below the threshold |
| FR-6 | Have the agent request more evidence through read-only tools |
| FR-7 | Have each conclusion cite one or more evidence IDs, and reject uncited claims |
| FR-8 | Report the root cause, evidence, confidence, up to 2 alternative hypotheses, the suggested `kubectl` fix (never executed), cost and latency |
| FR-9 | Output Markdown for humans and JSON for machines |

## 7. Non-functional requirements

| Area | Target |
| --- | --- |
| Latency | Rules path p95 < 3 s; LLM path p95 < 30 s |
| Cost | Rules path $0; LLM path ≤ $0.05 per triage (hard token cap) |
| Accuracy | ≥ 10 of 12 eval scenarios get the correct root cause; 0 uncited claims |
| Security | Read-only ClusterRole; no Secret `data` reads; redaction before the LLM; least privilege |
| Data residency | Provider is configurable; Bedrock in the customer's region is an option |
| Portability | Runs on GKE, EKS, AKS, Docker Desktop and kind with no code changes |
| Observability | JSON logs with a trace ID; tokens, cost, path and duration for each run |
| Resilience | LLM timeout, error or budget hit → falls back to a rules-only report |

## 8. Failure-mode behaviour

| Situation | System behaviour |
| --- | --- |
| LLM slow, down or rate-limited | Returns the rules-only report, flagged `llm_unavailable` |
| Token budget exhausted | Stops and returns partial findings with the evidence gathered so far |
| Evidence ambiguous | Low confidence plus the top 2 hypotheses; no forced answer |
| RBAC permission missing | Names the exact verb and resource missing |
| Target not found / pod already gone | Falls back to the owner Deployment and recent events |
| Model claims something not in the evidence | Verifier removes it and the report notes the removal |
| Huge logs | Tail and size cap; keyword-window sampling |

## 9. Evaluation plan

Scenarios are deployed to Docker Desktop Kubernetes locally (and `kind` in CI), each in its own `kt-*` namespace with an expected root-cause label:

1. OOMKilled (memory limit too low)
2. ImagePullBackOff (wrong tag)
3. CrashLoopBackOff, app exits on a missing env var
4. Missing Secret referenced by the pod
5. Missing ConfigMap key
6. Readiness probe failing (wrong port)
7. Liveness probe killing a slow-starting app
8. Pending, insufficient CPU
9. Pending, nodeSelector/taint mismatch
10. Bad rollout: a new ReplicaSet fails and the old one is healthy
11. Crash from a downstream dependency (DB DNS name wrong), *LLM path expected*
12. Mixed signals (probe failure *caused by* a config error), *LLM path expected*

**Metrics reported in the README:** accuracy, path taken (rules or LLM), uncited-claim count, p50/p95 latency, cost per scenario.

## 10. Tech stack and rationale

| Choice | Why | Alternative considered |
| --- | --- | --- |
| TypeScript / Node 20 | Strong typing for the evidence schema; matches existing production experience | Python (better ML ecosystem, but not needed here) |
| `@kubernetes/client-node` | Official client, works on every distribution | Shelling out to `kubectl` (fragile, harder to test) |
| Fastify | Lightweight, built-in schema validation | Express |
| Zod | Validates LLM tool I/O and report schema | Hand-written guards |
| Anthropic SDK + Bedrock adapter | Strong tool use; Bedrock covers data-residency needs | OpenAI / LangChain (extra abstraction not needed) |
| Vitest | Fast unit tests | Jest |
| Docker Desktop Kubernetes (local) + kind (CI) | Real cluster for evals; Docker Desktop is already installed and shares the local image store, kind is the only option on GitHub runners | Mocked API only; minikube/k3d |
| Pino | Structured JSON logs | Winston |

## 11. Agent-directed engineering setup ("compound")

- `CLAUDE.md`: architecture, conventions, rule-authoring contract, "never add write verbs" constraint
- Subagent / command: **add-rule** (spec → matcher → unit test → eval scenario → README row)
- Subagent / command: **review-agent-output** (checks redaction, citations, RBAC scope)
- Eval loop runs on every PR and blocks a merge on an accuracy regression
- `docs/decisions/`: short ADRs for key choices
- `docs/agent-log.md`: what agents got wrong during the build and the instructions or checks added to prevent it. This is evidence for the interview.

## 12. Deliverables

1. Public GitHub repository, including:
   - Source, tests, eval suite, Dockerfile, Helm chart, RBAC manifests
   - README: problem, architecture diagram, quick start on Docker Desktop, eval results, limitations
   - `CLAUDE.md`, agent commands, ADRs, agent log
2. Video (target \~10 min): problem framing, system design, tradeoffs, failure modes, with a live demo including one failure case
3. Submission email to hiring@damcogroup.com

## 13. Milestones

The deadline isn't confirmed (ask the recruiter). The plan below assumes about 7 working days.

| Day | Milestone | Exit criteria |
| --- | --- | --- |
| 1 | Repo scaffold, `CLAUDE.md`, CI, Docker Desktop cluster check + 12 scenario manifests | `make scenarios` deploys all broken workloads |
| 2 | Collector + evidence schema + redactor | Bundle collected for every scenario; redaction tests pass |
| 3 | Rule engine for the 8 patterns | Rules solve scenarios 1–10 |
| 4 | LLM provider layer + agent with tools + budget | Scenarios 11–12 resolved via the LLM path |
| 5 | Verifier, reporter, fallback paths, metrics | Failure-mode table behaviour demonstrated |
| 6 | Eval harness in CI, Helm chart, README, ADRs | Eval report generated in CI |
| 7 | Video script, recording, submission | Email sent |

## 14. Acceptance criteria

- All 12 scenarios run in CI on kind; accuracy ≥ 10/12
- Zero uncited claims across the eval run
- The LLM-outage scenario produces a rules-only report without crashing
- The ServiceAccount has no `create`, `update`, `patch` or `delete` verbs
- A fresh clone works with `make cluster-check scenarios eval` (Docker Desktop) in under 15 minutes

## 15. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| LLM hallucinates a cause | Verifier plus citations; rules handle the common cases |
| Secrets leak through logs | Redactor runs first; tests seeded with fake secrets |
| Scenarios too easy (look staged) | Two deliberately ambiguous, multi-cause scenarios |
| Scope creep (UI, auto-fix) | Out-of-scope list; v2 roadmap in the README |
| Docker Desktop / kind behave differently from managed clouds (single node, no metrics-server) | Only portable APIs used; cloud differences noted in the README |
| Local cluster is shared with unrelated workloads and the kubeconfig holds production contexts | Every command pins `--context`; scenarios isolated in labelled `kt-*` namespaces; cleanup by label only |

## 16. v2 roadmap (in the README, not built)

- Approval-gated remediation with an audit log
- Cloud log adapters (Cloud Logging, CloudWatch, Azure Monitor)
- Prometheus signals (CPU throttling, memory trend)
- Slack/Teams integration
- Learning from resolved incidents: retrieval over past reports

## 17. Open questions

- Submission deadline: \[to confirm with recruiter\]
- Video length conflict (5–10 min stated vs 12–17 min of sections): \[to confirm\]
- LLM API access: Anthropic key and/or AWS Bedrock access available? \[to confirm\]
