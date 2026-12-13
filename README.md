# kubetriage

[![ci](https://github.com/Yash-7827/kubetriage/actions/workflows/ci.yml/badge.svg)](https://github.com/Yash-7827/kubetriage/actions/workflows/ci.yml)

Read-only, evidence-cited incident triage for Kubernetes. Point it at a failing pod or Deployment
(or an Alertmanager alert) and it returns the root cause, the evidence behind every claim, a
confidence, up to two alternatives, a suggested `kubectl` fix it never runs, and what the run
cost. Full spec: [`docs/SOW.md`](docs/SOW.md).

## The problem

When a workload breaks, the on-call engineer runs the same `kubectl describe`, `get events` and
`logs --previous` loop every time, then pattern-matches. Most causes are routine (OOM kills, bad
image tags, missing Secrets, probes on the wrong port, unschedulable pods), but some only show when
several signals are read together: a ConfigMap that moves the port a probe checks, a crash caused
by a dependency's DNS name. Handing the whole problem to an LLM is slow, costs money per alert,
can invent causes, and must not be given cluster write access or secrets.

kubetriage answers the routine cases with deterministic rules at no cost, uses an LLM only for the
rest, under a hard budget, and refuses to report any claim it cannot tie to collected evidence. It
can read but never change the cluster, and it redacts secrets before anything else sees the data.

## How it works

```mermaid
flowchart TD
    A[CLI: kubetriage ns/pod] --> C
    B[POST /triage<br/>POST /webhook/alertmanager] --> C
    C[1. Collector<br/>K8s API, read-only ServiceAccount<br/>pods, events, logs, ReplicaSets, nodes, ConfigMaps] --> R
    R[2. Redactor<br/>regex + entropy; secrets never leave] --> E
    E{3. Rule engine<br/>9 pure rules, confidence score}
    E -- "confident (>= 0.8)" --> V
    E -- "ambiguous" --> L[4. LLM agent<br/>read-only tools, max 6 steps,<br/>token + $0.05 cap, deadline]
    L -- "finding" --> V
    L -- "timeout / error / budget" --> F[rules-only report<br/>flag llm_unavailable / budget_exhausted]
    F --> V
    V[5. Verifier<br/>every claim must cite an evidence id;<br/>drop or downgrade the rest] --> P
    P[6. Reporter<br/>Markdown / JSON: root cause, evidence, confidence,<br/>alternatives, fix as text, path, tokens, cost, latency]
```

Every evidence item gets a stable id (`ev:pod:…`, `ev:event:3`, `ev:log:pod/container:previous`).
Rules and the LLM must cite those ids; the verifier drops anything uncited and the report lists
what it removed. Design decisions are recorded in [`docs/decisions/`](docs/decisions/).

To understand the code in depth, read the [handbook](docs/handbook/README.md): 13 chapters with
architecture, sequence and decision diagrams for every module, flow and rule.

## Quickstart

Prerequisites: Node 22.19+ (`.nvmrc`), `kubectl`, Docker Desktop with Kubernetes enabled
(Settings → Kubernetes; context `docker-desktop`). CI uses kind instead.

```bash
npm ci && npm run build
npm run lint && npm run typecheck && npm test

make cluster-check                  # docker-desktop reachable, nodes Ready
make scenarios                      # 12 broken workloads in kt-* namespaces

# Triage one (Markdown report; --json for JSON)
node dist/cli.js kt-01-oom-killed/deployment/report-worker --context docker-desktop
node dist/cli.js kt-12-probe-config-mixed/deployment/gateway --context docker-desktop --simulate-llm-outage

make eval                           # all 12, writes eval/results.md (EVAL_LLM=real|mock|off)
make scenarios-down                 # deletes only the labelled kt-* namespaces
```

The LLM path needs credentials: `ant auth login` or `ANTHROPIC_API_KEY` (or
`KUBETRIAGE_LLM_PROVIDER=bedrock` with AWS credentials). Without them, ambiguous cases get the
rules-only report flagged `llm_unavailable`.

Every Makefile target passes `--context "$KUBE_CONTEXT"` explicitly (default `docker-desktop`) and
refuses any context other than `docker-desktop` or `kind-kubetriage`. Your current kube context is
never read or changed.

**In the cluster** (HTTP API and Alertmanager webhook), with the image and Helm chart:

```bash
make image                          # docker build -t kubetriage:dev . (multi-stage, runs as uid 1000)
kubectl --context docker-desktop create namespace kubetriage
kubectl --context docker-desktop -n kubetriage create secret generic kubetriage-llm --from-literal=api-key="$ANTHROPIC_API_KEY"
TOKEN=$(openssl rand -hex 24)
kubectl --context docker-desktop -n kubetriage create secret generic kubetriage-api --from-literal=token="$TOKEN"
helm install kubetriage deploy/helm/kubetriage --kube-context docker-desktop -n kubetriage \
  --set image.tag=dev \
  --set 'secretEnv[0].name=ANTHROPIC_API_KEY,secretEnv[0].secretName=kubetriage-llm,secretEnv[0].key=api-key' \
  --set 'secretEnv[1].name=KUBETRIAGE_API_TOKEN,secretEnv[1].secretName=kubetriage-api,secretEnv[1].key=token' \
  --set 'rbac.configMapReaderNamespaces={kt-12-probe-config-mixed}'
kubectl --context docker-desktop -n kubetriage port-forward svc/kubetriage 8080:8080 &
curl -s -XPOST localhost:8080/triage -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"target":"kt-01-oom-killed/deployment/report-worker","format":"markdown"}'
```

The chart's RBAC is the same read-only set as [`deploy/rbac.yaml`](deploy/rbac.yaml)
(`test/helm.test.ts` checks it). ConfigMaps are readable only in the namespaces listed in
`rbac.configMapReaderNamespaces`. The chart never stores secret values: `secretEnv` points at
Secrets you create. It refuses to install without a `KUBETRIAGE_API_TOKEN` entry unless
`auth.allowUnauthenticated=true`; `networkPolicy.enabled=true` limits who can reach the API.

## Results

`make eval` waits for each scenario's failure state, triages it and scores the report against
`expected.json`; it writes `eval/results.md` and per-scenario reports in
`eval/out/`. CI runs it on kind on every pull request, with the LLM replaced by canned answers,
and publishes the table in the job summary.

Latest recorded run: CI on kind (`kind-kubetriage`), 2026-12-11, commit `5a2d019` (pull request
#9), LLM replaced by canned answers ([run](https://github.com/Yash-7827/kubetriage/actions/runs/48732982025)).
The in-cluster smoke test (Helm install, `POST /triage`, simulated LLM outage) passed in the same run.

| Metric | Result | Target (SOW §7) |
|---|---|---|
| Correct root cause | **12 / 12** | ≥ 10 / 12 |
| Path as expected | 12 / 12 | rules for 01–10, llm for 11–12 |
| Uncited claims dropped by the verifier | 0 | 0 |
| Latency p50 / p95, rules path (n=10) | 72 ms / 108 ms | p95 < 3 s |
| Latency p50 / p95, LLM path (n=2, mock) | 81 ms / 90 ms | p95 < 30 s |
| Cost, total | $0 (mock LLM) | rules $0; LLM ≤ $0.05 per triage |

| # | Expected | Got | Path (expected) | Confidence |
|---|---|---|---|---|
| 01 | `oom-killed` | `oom-killed` | rules (rules) | 0.85 |
| 02 | `image-pull-backoff` | `image-pull-backoff` | rules (rules) | 0.85 |
| 03 | `crashloop-exit` | `crashloop-exit` | rules (rules) | 0.85 |
| 04 | `missing-secret` | `missing-secret` | rules (rules) | 0.85 |
| 05 | `missing-configmap-key` | `missing-configmap-key` | rules (rules) | 0.85 |
| 06 | `readiness-failing` | `readiness-failing` | rules (rules) | 0.85 |
| 07 | `liveness-restart` | `liveness-restart` | rules (rules) | 0.85 |
| 08 | `unschedulable` | `unschedulable` | rules (rules) | 0.85 |
| 09 | `unschedulable` | `unschedulable` | rules (rules) | 0.85 |
| 10 | `bad-rollout` | `bad-rollout` | rules (rules) | 0.92 |
| 11 | `dependency-dns-misconfig` | `dependency-dns-misconfig` | llm (llm) | 0.85 |
| 12 | `config-error-causes-probe-failure` | `config-error-causes-probe-failure` | llm (llm) | 0.88 |

Notes:

- The first kind runs (pull requests #7 and #8) scored 10/12: on a real cluster the collector
  mistook the injected `kube-root-ca.crt` ConfigMap for app configuration (07), and crashloop-exit
  and readiness-failing did not match the early states a fast trigger sees (03: `terminated`
  between restarts; 06: probe failures inside the start-up window). All three are fixed, with
  fixtures for those states; see `docs/agent-log.md`.
- Latencies are the triage's own `durationMs`; with the mock, the LLM-path figures do not include
  model time.

CI's LLM answers are canned (`eval/scenarios/*/llm-mock.json`), so CI proves the pipeline end to
end (escalation, agent loop, verifier, report, scoring) but not the model's accuracy; for that, run
`make eval` with real credentials.

### Eval scenarios

Each runs in its own `kt-<nn>-<name>` namespace; `expected.json` gives the root cause, the
expected path and the failure state to wait for (`waitFor`).

| # | Scenario | Expected root cause | Path |
|---|---|---|---|
| 01 | Memory limit too low | `oom-killed` | rules |
| 02 | Image tag does not exist | `image-pull-backoff` | rules |
| 03 | App exits: missing env var | `crashloop-exit` | rules |
| 04 | Missing Secret | `missing-secret` | rules |
| 05 | Missing ConfigMap key | `missing-configmap-key` | rules |
| 06 | Readiness probe on wrong port | `readiness-failing` | rules |
| 07 | Liveness kills slow-starting app | `liveness-restart` | rules |
| 08 | Pending: insufficient CPU | `unschedulable` | rules |
| 09 | Pending: nodeSelector mismatch | `unschedulable` | rules |
| 10 | Bad rollout, old ReplicaSet healthy | `bad-rollout` | rules |
| 11 | Wrong DB DNS name | `dependency-dns-misconfig` | llm |
| 12 | Probe failure caused by config error | `config-error-causes-probe-failure` | llm |

## Rules

Each rule is a pure function of a redacted evidence bundle (`src/rules/`), cites the evidence ids
it relies on, and is tested against fixtures in `test/fixtures/` (`npm run fixtures:rules`
regenerates them from `test/fixtures/cases.ts`). Findings at or above 0.8 confidence are final;
below that, triage escalates to the LLM. Suggested fixes are text only and never executed.

| Rule | Fires when | Confidence | Does not fire / lower when | Scenarios |
|---|---|---|---|---|
| `bad-rollout` | Newest ReplicaSet not ready (failing pods or `ProgressDeadlineExceeded`) while an older revision is ready | 0.92 (outranks per-pod rules) | rollout still progressing normally; only one revision | 10 |
| `oom-killed` | Container's state or last state is `OOMKilled` and it is not running and ready | 0.85 | recovered since; exit 137 without `OOMKilled` | 01 |
| `image-pull-backoff` | Waiting `ImagePullBackOff` / `ErrImagePull` / `InvalidImageName` with a not-found, denied or malformed-reference error | 0.85; 0.6 for rate limits, unreachable registry or no error | pull still in progress | 02 |
| `missing-secret` | Kubelet reports `secret "x" not found` or a missing key in a Secret (Secret data is never read) | 0.85 | ConfigMap errors | 04 |
| `missing-configmap-key` | Kubelet reports `configmap "x" not found` or a missing key; or the collector finds a required ConfigMap/key absent | 0.85; 0.75 from the reference check alone | optional references; Secret errors | 05 |
| `unschedulable` | Pending, `PodScheduled=False/Unschedulable` or `FailedScheduling`: resources, node selector/affinity, taints, pod limit | 0.85; 0.6 for unbound PVCs | pod already scheduled (e.g. `ContainerCreating`) | 08, 09 |
| `liveness-restart` | Kubelet `Killing … failed liveness probe` events | 0.85; 0.6 if the probe port is declared and a ConfigMap is mounted | exit 137 without a liveness kill | 07, (12) |
| `readiness-failing` | Running, not ready, readiness `Unhealthy` events past the start-up window, no liveness kills | 0.85 if the probe port is undeclared; 0.75 otherwise; 0.6 with a mounted ConfigMap | still starting; liveness is killing it | 06 |
| `crashloop-exit` | `CrashLoopBackOff` with a non-zero last exit; cause taken from the previous log | 0.85 self-contained (env/config/file); 0.7 other error line; 0.6 no signal; 0.5 dependency unreachable | `OOMKilled`; liveness kills | 03, (11) |

Scenarios 11 and 12 match a rule only below 0.8, so they reach the LLM by design.

The engine (`runRules` in `src/rules/engine.ts`) runs every rule and returns the
highest-confidence result as `confident` when it is at or above the threshold (default 0.8,
option `threshold`, any value in [0, 1]), or `ambiguous` otherwise: `no-match`,
`below-threshold`, or `tie` when two rules share the top confidence (no forced answer). Either
way it returns the best guess and up to two alternatives. A rule that throws or returns an
invalid finding is skipped and listed in `errors`; it never fails the run.

## Usage reference

### Triage

The pipeline is collect → redact → rules → LLM agent (only when the rules are ambiguous) → verify →
report. The report gives the root cause, confidence, the claims with the evidence ids they cite,
a suggested `kubectl` fix (text only, never executed), up to 2 alternative hypotheses, the cited
evidence, the path (`rules`, `llm` or `fallback`), tokens, cost and duration. `--json` (or
`--format json`) prints the same report as JSON (`ReportSchema` in `src/types.ts`).

| Flag | Meaning |
|---|---|
| `--context <name>` | Kube context (default `$KUBE_CONTEXT`; in a pod, its ServiceAccount). The current context is never used |
| `--format markdown\|json`, `--json` | Report format (default Markdown) |
| `--timeout <ms>` | Evidence collection deadline (default 15000) |
| `--threshold <0-1>` | Rule confidence that skips the LLM (default 0.8) |
| `--no-llm` | Never call the LLM: ambiguous cases get the rules-only report, path `rules` |
| `--simulate-llm-outage` | The LLM is "down": escalations take the real fallback path and return the rules-only report, path `fallback`, flagged `llm_unavailable` |

**Verifier** (`src/verify/`). Every finding, from the rules or the LLM, is checked against the
evidence the run holds (the bundle plus anything the agent fetched). Unknown ids are removed from
a claim; a claim left with none is dropped; a finding that lost claims has its confidence scaled
by kept / total claims; a finding with no cited claim is dropped. The report lists every removal
(`droppedClaims`, `downgraded`) and the Markdown shows them under "Removed by the verifier".

**Flags.** `llm_unavailable` (LLM timeout, error, refusal or simulated outage), `budget_exhausted`
(token or cost cap hit) and `ambiguous` (no finding, a finding below the threshold, or a tie).
Missing RBAC permissions are listed by verb and resource.

**HTTP server** (`KUBETRIAGE_API_TOKEN=… npm run dev:server`, or `node dist/server.js`; port `$PORT`, default 8080):

| Route | Body / query | Response |
|---|---|---|
| `POST /triage` | `{"target": "<ns>/<pod>" \| "<ns>/deployment/<name>", "format"?: "json" \| "markdown", "simulateLlmOutage"?: true}` | The report (200), 400 bad input, 401 no token, 403 namespace not allowed, 409 target already running, 429 busy or hourly cap reached |
| `POST /webhook/alertmanager` | Alertmanager webhook (version 4) | 202 at once with `accepted` (target, traceId) and `skipped`; each firing alert with a `namespace` and a `pod` (or `deployment`) label is triaged in the background, at most 10 per call |
| `GET /reports/:traceId` | `?format=json\|markdown` | One of the last 100 reports |
| `GET /healthz` | | `{"status":"ok"}` |

Reports contain redacted logs and events and an escalation costs money, so the server fails
closed: it refuses to start without `KUBETRIAGE_API_TOKEN` (required as `Authorization: Bearer
<token>` on every route but `/healthz`) unless `KUBETRIAGE_ALLOW_UNAUTHENTICATED=true`. At most 4
triages run at once (`/triage` and webhook together), one target is never triaged twice at the
same time, and at most `KUBETRIAGE_MAX_TRIAGES_PER_HOUR` start per rolling hour, which caps LLM
spend at that many times `KUBETRIAGE_AGENT_MAX_COST_USD`.

| Variable | Default | Meaning |
|---|---|---|
| `KUBETRIAGE_RULE_THRESHOLD` | `0.8` | Rule-engine confidence threshold |
| `KUBETRIAGE_COLLECT_TIMEOUT_MS` | `15000` | Evidence collection deadline |
| `KUBETRIAGE_SIMULATE_LLM_OUTAGE` | unset | `1` or `true`: same as `--simulate-llm-outage`, for the CLI and the server |
| `KUBETRIAGE_API_TOKEN` | unset | Bearer token the server requires; without it the server does not start |
| `KUBETRIAGE_ALLOW_UNAUTHENTICATED` | unset | `true`: start without a token (local demos only) |
| `KUBETRIAGE_NAMESPACES` | unset (all) | Comma-separated namespaces the server may triage; others get 403 |
| `KUBETRIAGE_MAX_TRIAGES_PER_HOUR` | `60` | Triages started per rolling hour (`/triage` and webhook) |

Every run logs one `triage complete` JSON line with `traceId`, `path`, `rootCause`, `confidence`,
`flags`, `tokens`, `costUsd`, `uncitedClaims` and `durationMs`.

**Postman collection** ([`postman/`](postman/)): every route with tests, for demos and manual
testing. Import `kubetriage.postman_collection.json` and the `kubetriage.local` environment, set
`apiToken` to the server's `KUBETRIAGE_API_TOKEN`, and run it against the eval scenarios. Folders:

| Folder | Shows | Needs |
|---|---|---|
| Health and auth | `/healthz`; 401 without or with a wrong token | |
| Rules path | Scenarios 01–10: root cause, `rules` path, $0, cited claims | `make scenarios` |
| LLM path | Scenarios 11–12 answered by the agent within $0.05 | LLM key on the server |
| Failure modes | 11 and 12 with the LLM down: rules-only report, `fallback`, `llm_unavailable` | |
| Reports | Markdown report; `GET /reports/:traceId` as JSON and Markdown | |
| Alertmanager webhook | 202, firing alert triaged in the background, resolved and unlabelled alerts skipped | |
| Input validation | 400 for bad targets, unknown fields and formats; 404 for unknown trace ids | |
| Access control | 403 outside `KUBETRIAGE_NAMESPACES` | server started with it set |

From the command line, the way CI runs it against the in-cluster server:

```bash
npx --yes newman@6.2.3 run postman/kubetriage.postman_collection.json \
  -e postman/kubetriage.local.postman_environment.json --env-var apiToken="$TOKEN" \
  --folder "Health and auth" --folder "Rules path" --folder "Failure modes"
```

### LLM agent

When the rule engine is `ambiguous`, the agent (`src/agent/`) gets the redacted bundle plus the
rule hints. It can fetch more evidence with five read-only tools, each limited to the target's
namespace: `get_events`, `get_logs(previous, tail)`, `get_owner`, `get_rollout_history` and
`get_node_conditions`. Fetched evidence is redacted and given an evidence id. The agent answers
through a `submit_finding` tool, and only claims that cite known evidence ids are kept.

Every run is bounded by a step limit, a total token budget, a dollar cap and a deadline. On a
timeout, provider error, refusal or exhausted budget it returns a `fallback` outcome
(`llm_unavailable` or `budget_exhausted`) instead of throwing, so triage can fall back to the
rules.

| Variable | Default | Meaning |
|---|---|---|
| `KUBETRIAGE_LLM_PROVIDER` | `anthropic` | `anthropic` (credentials: `ant auth login` or `ANTHROPIC_API_KEY`) or `bedrock` (AWS credential chain, `AWS_REGION`) |
| `KUBETRIAGE_LLM_MODEL` | `claude-sonnet-5-5` / `anthropic.claude-sonnet-5-5` | Model id (Sonnet 5.5 fits the $0.05 cap; `claude-opus-5-5` needs a higher cap) |
| `KUBETRIAGE_LLM_EFFORT` | `medium` | `low`, `medium` or `high` |
| `KUBETRIAGE_LLM_PRICE` | built-in table | `<input>,<output>` USD per million tokens (set it for Bedrock or unlisted models) |
| `KUBETRIAGE_AGENT_MAX_STEPS` | `6` | Model calls per triage (1-6) |
| `KUBETRIAGE_AGENT_TOKEN_BUDGET` | `60000` | Tokens per triage, input (cached included) and output |
| `KUBETRIAGE_AGENT_MAX_COST_USD` | `0.05` | Dollar cap per triage (SOW §7) |
| `KUBETRIAGE_AGENT_TIMEOUT_MS` | `25000` | Deadline for the whole agent run |
| `KUBETRIAGE_LLM_CALL_TIMEOUT_MS` | `20000` | Timeout per model call |
| `KUBETRIAGE_LLM_MAX_TOKENS_PER_CALL` | `4096` | Output cap per call |

`make agent-eval` runs only collect, rules and agent on scenarios 11 and 12 and writes
`eval/agent-results.json` (useful while tuning the agent; it costs money).

## Limitations

- **Kubernetes API only.** Logs are the current and previous container's, tail- and size-capped.
  No log backend (Loki, CloudWatch), metrics (no `metrics.k8s.io` dependency), traces, Services,
  Endpoints, NetworkPolicies, PVC details or cloud resources.
- **Single target.** One pod or Deployment per triage; no correlation across workloads or
  incidents, and StatefulSets, DaemonSets and Jobs are not first-class targets yet.
- **ConfigMaps per namespace.** Without a `configMapReaderNamespaces` entry the collector records
  a missing permission and config-driven causes (scenario 12) are harder to find. Secret contents
  are never read, by design.
- **Nine rules.** Anything else goes to the LLM, whose answer is only as good as the evidence and
  the budget allow; with no credentials or after a failure, you get the rules' best guess.
- **Cost is estimated** from a price table, not billed usage.
- **In-memory server state.** Webhook reports are kept for the last 100 runs in one process; a
  restart loses them, and replicas do not share them.
- **Evaluated on 12 synthetic scenarios** on Docker Desktop and kind, not on production incidents.

## v2 roadmap

- More `LogSource` backends (Loki, CloudWatch Logs, Cloud Logging) and keyword-window sampling of
  large logs.
- More evidence: Services and Endpoints (would catch scenario 11's wrong Service name directly),
  NetworkPolicies, PVCs, HPA, StatefulSet/DaemonSet/Job targets.
- Posting reports to Slack/Teams and back to Alertmanager silences or annotations.
- Persistent report store and a small UI; dedupe repeated alerts across replicas.
- Learning from resolved incidents: retrieval over past reports as agent context.
- Recorded real-LLM responses replayed in CI, to track model accuracy over time.
- Policy-gated remediation as a separate, opt-in component (kubetriage itself stays read-only).
