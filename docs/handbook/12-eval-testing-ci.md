# 12. Eval, tests, CI and Postman

Three layers check kubetriage:

```mermaid
flowchart TB
  subgraph L1["Unit and integration tests (vitest, no cluster)"]
    U1["rules on fixture bundles"]
    U2["redaction, verifier, fix guard, renderers"]
    U3["agent with a scripted provider"]
    U4["collector and server with fakes"]
    U5["RBAC, Helm, read-only source checks"]
  end
  subgraph L2["Eval (real cluster: Docker Desktop or kind)"]
    E1["12 broken workloads deployed"] --> E2["wait for the failure state"] --> E3["triage"] --> E4["score vs expected.json"]
  end
  subgraph L3["API smoke test (Postman / Newman)"]
    P1["the Helm-installed server in kind"] --> P2["auth, scenarios, fallbacks,<br/>reports, webhook, validation"]
  end
  L1 --> L2 --> L3
```

## Eval harness

| File | Role |
|------|------|
| [`eval/scenarios/<nn>-<name>/manifest.yaml`](../../eval/scenarios/) | A broken workload in namespace `kt-<nn>-<name>`, labelled `app.kubernetes.io/part-of=kubetriage-eval` |
| `eval/scenarios/<nn>-<name>/expected.json` | Expected `rootCause`, `expectedPath`, `target`, `waitFor` |
| `eval/scenarios/<nn>-<name>/llm-mock.json` | Canned agent answer (scenarios 11, 12) for `--llm mock` |
| [`eval/scenarios.ts`](../../eval/scenarios.ts) | Loads and validates scenarios (Zod) |
| [`eval/run.ts`](../../eval/run.ts) | The harness: wait, triage, score, write results |
| [`eval/lib.ts`](../../eval/lib.ts) | Pure parts: `failureReached`, `score`, `summarize`, `meetsTargets`, `renderResults` |
| [`eval/mock-provider.ts`](../../eval/mock-provider.ts) | Replays `llm-mock.json`, resolving evidence ids by selector |
| [`eval/agent-run.ts`](../../eval/agent-run.ts) | `make agent-eval`: real LLM on scenarios 11 and 12 |
| [`eval/capture-fixtures.ts`](../../eval/capture-fixtures.ts) | `make fixtures`: saves redacted bundles from live scenarios |

### The 12 scenarios

| # | Namespace | Target | Expected root cause | Path |
|---|-----------|--------|---------------------|------|
| 01 | `kt-01-oom-killed` | deployment/report-worker | oom-killed | rules |
| 02 | `kt-02-image-pull-backoff` | deployment/web | image-pull-backoff | rules |
| 03 | `kt-03-crashloop-missing-env` | deployment/billing-api | crashloop-exit | rules |
| 04 | `kt-04-missing-secret` | deployment/orders-api | missing-secret | rules |
| 05 | `kt-05-missing-configmap-key` | deployment/catalog | missing-configmap-key | rules |
| 06 | `kt-06-readiness-failing` | deployment/frontend | readiness-failing | rules |
| 07 | `kt-07-liveness-restart` | deployment/search-indexer | liveness-restart | rules |
| 08 | `kt-08-unschedulable-cpu` | deployment/ml-batch | unschedulable | rules |
| 09 | `kt-09-unschedulable-node-selector` | deployment/gpu-inference | unschedulable | rules |
| 10 | `kt-10-bad-rollout` | deployment/checkout | bad-rollout | rules |
| 11 | `kt-11-dependency-dns` | deployment/orders-api | dependency-dns-misconfig | llm |
| 12 | `kt-12-probe-config-mixed` | deployment/gateway | config-error-causes-probe-failure | llm |

### Eval flow

```mermaid
flowchart TD
  A["make scenarios<br/>(kubectl --context $KUBE_CONTEXT apply)"] --> B["make eval → eval/run.ts"]
  B --> G{"context is docker-desktop<br/>or kind-kubetriage?"}
  G -- no --> X["refuse"]
  G -- yes --> L["for each scenario"]
  L --> W["collect + redact; failureReached(bundle, waitFor)?<br/>(restarts, waiting reason, event count,<br/>pod phase, revisions; not 'not found')"]
  W -- "not yet, time left" --> W
  W -- "ready or EVAL_WAIT_S passed" --> T["triage(target), LLM = real | mock | off"]
  T --> O["eval/out/&lt;id&gt;.json and .md"]
  O --> S["score: correct = rootCause matches;<br/>pathMatches; uncitedClaims; cost; duration"]
  S --> L
  L -- done --> R["eval/results.md<br/>(table + p50/p95 + totals)"]
  R --> M{"meetsTargets:<br/>≥ 10/12 correct and 0 uncited claims?"}
  M -- no --> F["exit 1 (unless --no-fail)"]
  M -- yes --> OK["exit 0"]
```

Waiting on the evidence bundle (not on `kubectl wait`) means the harness judges readiness on
exactly what triage will see.

| Option | Env | Default | Meaning |
|--------|-----|---------|---------|
| `--llm real\|mock\|off` | `EVAL_LLM` | real | Real provider, canned answers, or rules only |
| `--wait <s>` | `EVAL_WAIT_S` | 300 | Max wait per scenario for the failure state |
| `--no-fail` | | off | Do not exit 1 when targets are missed |
| positional ids | `SCENARIOS` (make) | all | e.g. `01 12` |

## Unit and integration tests

Run with `npm test` (vitest). Nothing needs a cluster or network.

| Area | Tests | Built on |
|------|-------|----------|
| Rules | [`test/rules/*.test.ts`](../../test/rules/), one per rule + `engine`, `overlap`, `fixtures` | fixture bundles in [`test/fixtures/`](../../test/fixtures/) (positive cases and near misses, e.g. `oom-killed.recovered.json`, `readiness-failing.starting.json`) |
| Redaction | [`test/redact.test.ts`](../../test/redact.test.ts) | [`test/helpers/fake-secrets.ts`](../../test/helpers/fake-secrets.ts) (secrets built at run time so scanners do not flag the repo) |
| Collector | [`test/collector.test.ts`](../../test/collector.test.ts), [`kube-http.test.ts`](../../test/kube-http.test.ts) | [`test/helpers/fake-cluster.ts`](../../test/helpers/fake-cluster.ts); a local HTTP server for client-node behaviour |
| Agent | [`test/agent/agent.test.ts`](../../test/agent/agent.test.ts) | [`test/helpers/mock-provider.ts`](../../test/helpers/mock-provider.ts) |
| LLM providers | [`test/llm/provider.test.ts`](../../test/llm/provider.test.ts) | fake Messages client |
| Verifier, fix guard | [`test/verify/verify.test.ts`](../../test/verify/verify.test.ts) | |
| Renderers | [`test/report/render.test.ts`](../../test/report/render.test.ts) | |
| Orchestrator | [`test/triage.test.ts`](../../test/triage.test.ts) | fake cluster + mock provider, every path and flag |
| Server | [`test/server.test.ts`](../../test/server.test.ts) | `fastify.inject`, fake triage function |
| CLI, config, target, types | `cli`, `config`, `target`, `types`, `kubeconfig` tests | |
| Safety | [`rbac`](../../test/rbac.test.ts), [`helm`](../../test/helm.test.ts), [`readonly`](../../test/readonly.test.ts) | manifests, `helm template`, source scan |
| Eval and scenarios | [`eval.test.ts`](../../test/eval.test.ts), [`scenarios.test.ts`](../../test/scenarios.test.ts) | scoring logic; manifests stay in `kt-*` namespaces with the label |
| Postman | [`test/postman.test.ts`](../../test/postman.test.ts) | collection structure and coverage |

Fixtures are generated: [`test/fixtures/cases.ts`](../../test/fixtures/cases.ts) describes each
case, and `build-rule-fixtures.ts` writes the JSON bundles, so a schema change regenerates all of
them consistently.

## CI

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs on pushes and pull requests to
`main`.

```mermaid
flowchart LR
  subgraph check["job: check (10 min)"]
    C1["npm ci"] --> C2["lint"] --> C3["typecheck"] --> C4["npm test"] --> C5["build"]
  end
  subgraph eval["job: eval (30 min) · KUBE_CONTEXT=kind-kubetriage · EVAL_LLM=mock"]
    E1["install kind + helm"] --> E2["make kind-up"] --> E3["make scenarios"] --> E4["make eval<br/>(results → job summary + artifact)"]
    E4 --> E5["docker build · kind load<br/>random API token → Secret<br/>helm install --wait"]
    E5 --> E6["port-forward svc/kubetriage<br/>newman: 6 folders"]
    E6 -. failure .-> E7["dump pods and server logs"]
  end
  check --> eval
```

The eval job uses mock LLM answers, so CI needs no API key and costs nothing. The real-LLM run is
`make eval` (or `make agent-eval`) on a workstation with credentials.

## Makefile

| Target | Does |
|--------|------|
| `make cluster-check` | Fails unless `$KUBE_CONTEXT` is reachable and every node is Ready |
| `make scenarios` | Deploys every scenario |
| `make scenarios-down` | Deletes only `kt-*` namespaces with the eval label |
| `make eval` | Runs the harness (`EVAL_LLM`, `SCENARIOS`) |
| `make agent-eval` | Real LLM on scenarios 11 and 12 (costs money) |
| `make fixtures` | Captures redacted bundles from live scenarios |
| `make image` | Builds the container image |
| `make kind-up` | CI only: creates the kind cluster |
| `make test` / `lint` / `build` | npm scripts |

Every target goes through `guard-context`: `KUBE_CONTEXT` must be `docker-desktop` or
`kind-kubetriage`, and every kubectl call passes `--context` explicitly.

## Postman collection

[`postman/kubetriage.postman_collection.json`](../../postman/kubetriage.postman_collection.json)
(28 requests) and the local environment file. Every request has test scripts.

| Folder | Requests | Run in CI |
|--------|----------|-----------|
| Health and auth | 3 (healthz without a token; triage without a token → 401; wrong token → 401) | yes |
| Rules path | 10 (scenarios 01–10, each must be `path: rules` with the right root cause) | yes |
| LLM path | 2 (scenarios 11, 12) | no (needs an LLM key) |
| Failure modes | 2 (11 and 12 with `simulateLlmOutage`: fallback, `llm_unavailable`) | yes |
| Reports | 3 (a report as markdown; the last report by trace id as JSON and as markdown) | yes |
| Alertmanager webhook | 2 (a firing alert is accepted and triaged in the background; then its report is fetched) | yes |
| Input validation | 5 (malformed target, unknown field, webhook without alerts, unknown report format → 400; unknown trace id → 404) | yes |
| Access control | 1 (namespace outside `KUBETRIAGE_NAMESPACES` → 403) | no (needs the allow-list set) |

```bash
npx newman run postman/kubetriage.postman_collection.json -e postman/kubetriage.local.postman_environment.json --env-var apiToken="$API_TOKEN"
```
