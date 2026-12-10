# kubetriage

Read-only, evidence-cited incident triage for Kubernetes. See [`docs/SOW.md`](docs/SOW.md) for the full spec.

> Status: the full pipeline (collector, redactor, rules, LLM agent, verifier, Markdown/JSON
> reports, CLI and HTTP server) is implemented. Eval in CI, Helm chart and ADRs come next.

## Quick start (local, Docker Desktop)

Prerequisites: Node 22.19+ (see `.nvmrc`), `kubectl`, Docker Desktop with Kubernetes enabled
(Settings → Kubernetes → Enable Kubernetes; context `docker-desktop`).

```bash
npm ci
npm run lint && npm run typecheck && npm test

make cluster-check     # verifies the docker-desktop context is reachable and Ready
make scenarios         # deploys the 12 broken workloads into kt-* namespaces
kubectl --context docker-desktop get pods -A -l app.kubernetes.io/part-of=kubetriage-eval
make scenarios-down    # deletes only the labelled kt-* namespaces
```

Every Makefile target passes `--context "$KUBE_CONTEXT"` explicitly (default `docker-desktop`) and
refuses any context other than `docker-desktop` or `kind-kubetriage`. Your current kube context is
never read or changed. CI uses kind (`KUBE_CONTEXT=kind-kubetriage make kind-up`).

## Triage

```bash
npm run build
KUBE_CONTEXT=docker-desktop node dist/cli.js kt-01-oom-killed/<pod>              # Markdown report
node dist/cli.js kt-10-bad-rollout/deployment/checkout --context docker-desktop --json
node dist/cli.js kt-12-probe-config-mixed/<pod> --context docker-desktop --simulate-llm-outage
```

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

**HTTP server** (`npm run dev:server`, or `node dist/server.js`; port `$PORT`, default 8080):

| Route | Body / query | Response |
|---|---|---|
| `POST /triage` | `{"target": "<ns>/<pod>" \| "<ns>/deployment/<name>", "format"?: "json" \| "markdown", "simulateLlmOutage"?: true}` | The report (200), 400 bad input, 409 target already running, 429 busy |
| `POST /webhook/alertmanager` | Alertmanager webhook (version 4) | 202 at once with `accepted` (target, traceId) and `skipped`; each firing alert with a `namespace` and a `pod` (or `deployment`) label is triaged in the background, at most 10 per call |
| `GET /reports/:traceId` | `?format=json\|markdown` | One of the last 100 reports |
| `GET /healthz` | | `{"status":"ok"}` |

At most 4 triages run at once (`/triage` and webhook together), and one target is never triaged
twice at the same time. Reports contain redacted logs and events and an escalation costs money, so
set `KUBETRIAGE_API_TOKEN` to require `Authorization: Bearer <token>` on every route but `/healthz`.

| Variable | Default | Meaning |
|---|---|---|
| `KUBETRIAGE_RULE_THRESHOLD` | `0.8` | Rule-engine confidence threshold |
| `KUBETRIAGE_COLLECT_TIMEOUT_MS` | `15000` | Evidence collection deadline |
| `KUBETRIAGE_SIMULATE_LLM_OUTAGE` | unset | `1` or `true`: same as `--simulate-llm-outage`, for the CLI and the server |
| `KUBETRIAGE_API_TOKEN` | unset | Bearer token the server requires |

Every run logs one `triage complete` JSON line with `traceId`, `path`, `rootCause`, `confidence`,
`flags`, `tokens`, `costUsd`, `uncitedClaims` and `durationMs`.

## LLM agent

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

`make agent-eval` runs collect, rules and agent on deployed scenarios 11 and 12
(`SCENARIOS="11 12"`) and writes `eval/agent-results.json`. It calls the LLM, so it costs money.

## Eval scenarios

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
