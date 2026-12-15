# 3. Entry points and configuration

kubetriage has two front doors, which share one pipeline:

```mermaid
flowchart LR
  subgraph Front["Front doors"]
    CLI["CLI<br/>src/cli.ts"]
    HTTP["HTTP server<br/>src/server.ts"]
  end
  subgraph Shared["Shared"]
    PT["parseTarget()<br/>src/target.ts"]
    CFG["loadConfig()<br/>src/config.ts"]
    KC["loadKubeConfig()<br/>src/collector/kubeconfig.ts"]
    CR["createClusterReader()<br/>src/collector/kube.ts"]
    TR["triage()<br/>src/triage.ts"]
    RN["render()<br/>src/report/index.ts"]
  end
  CLI --> PT & CFG & KC
  HTTP --> PT & CFG & KC
  KC --> CR --> TR
  CFG --> TR
  PT --> TR --> RN
```

This chapter covers the CLI, targets, configuration, kubeconfig loading, errors and logging. The
HTTP server has its own chapter ([10](10-http-server.md)).

## CLI

[`src/cli.ts`](../../src/cli.ts) exports `main(argv, io)`, which returns an exit code. It runs only
when the file is executed directly (`invokedDirectly()` resolves the npm bin symlink with
`realpath`), so tests can import and call `main` with fake I/O.

```
kubetriage <ns>/<pod> | <ns>/deployment/<name> [--format markdown|json] [--json] [--context <name>]
           [--timeout <ms>] [--threshold <0-1>] [--no-llm] [--simulate-llm-outage]
kubetriage collect <ns>/<pod> | <ns>/deployment/<name> [--json] [--context <name>] [--timeout <ms>]
```

| Flag | Effect |
|------|--------|
| `--format` / `--json` | Report format (default markdown). With `collect`, `--json` prints the redacted bundle. |
| `--context` | Kube context. Default `$KUBE_CONTEXT`; the kubeconfig's current context is never used. |
| `--timeout` | Collection deadline in ms (default 15000) |
| `--threshold` | Rule confidence needed to skip the LLM (default 0.8) |
| `--no-llm` | Never call the LLM. Ambiguous cases get the rules-only report. |
| `--simulate-llm-outage` | The LLM is "down": escalations take the fallback path with `llm_unavailable` |

```mermaid
flowchart TD
  A["main(argv)"] --> B{"first arg"}
  B -- "missing, -h, --help" --> H["print usage · exit 0"]
  B -- "collect" --> C["parse flags + target"]
  B -- "a target" --> D["parse flags + target"]
  C -- "bad flag or target" --> E2["usage error · exit 2"]
  D -- "bad flag or target" --> E2
  D --> CF["loadConfig(env)"]
  CF -- "invalid env" --> E2
  C --> KC["loadKubeConfig(context)"]
  CF --> KC
  KC -- "KubeConfigError" --> E2
  C --> COL["collect() → redactBundle()"]
  COL --> PR1["print bundle JSON or a summary · exit 0"]
  KC --> TR["triage(target, deps, opts)"]
  TR --> PR2["render(report, format) → stdout · exit 0"]
  TR -- "unexpected error" --> E1["message on stderr · exit 1"]
```

Exit codes: `0` success (a report was printed, whatever it says), `2` usage or configuration
error, `1` unexpected error.

`kubetriage collect` is a debugging tool: it shows exactly the redacted evidence the rules and
the LLM would see, without running them. `make fixtures` uses it to capture test fixtures from
the eval scenarios.

## Targets

[`parseTarget()`](../../src/target.ts) accepts `<ns>/<pod>` or `<ns>/deployment/<name>` and
validates the names with `TriageTargetSchema`. A pod target triages one pod (and looks up its
owners). A deployment target triages the deployment, its rollout history and its worst pods
([chapter 4](04-collector.md)).

## Configuration

[`loadConfig(env)`](../../src/config.ts) parses environment variables with Zod and returns
`{ llm, agent, triage }`. Invalid values fail at start-up with a clear message. Secrets (API
keys, AWS credentials) are **not** read here: the SDKs find their own credentials.

| Variable | Default | Group | Meaning |
|----------|---------|-------|---------|
| `KUBETRIAGE_LLM_PROVIDER` | `anthropic` | llm | `anthropic` or `bedrock` |
| `KUBETRIAGE_LLM_MODEL` | `claude-sonnet-5-5` (Bedrock: `anthropic.claude-sonnet-5-5`) | llm | Model id |
| `KUBETRIAGE_LLM_EFFORT` | `medium` | llm | `low`, `medium` or `high` |
| `KUBETRIAGE_LLM_PRICE` | built-in table | llm | `"<input>,<output>"` USD per million tokens; cache prices derived (0.1× read, 1.25× write) |
| `AWS_REGION` | SDK default | llm | Bedrock region |
| `KUBETRIAGE_AGENT_MAX_STEPS` | `6` (max 6) | agent | Model calls per run |
| `KUBETRIAGE_AGENT_TOKEN_BUDGET` | `60000` | agent | All tokens read and written in one run |
| `KUBETRIAGE_AGENT_MAX_COST_USD` | `0.05` | agent | Dollar cap per run |
| `KUBETRIAGE_AGENT_TIMEOUT_MS` | `25000` | agent | Deadline for the whole agent run |
| `KUBETRIAGE_LLM_CALL_TIMEOUT_MS` | `20000` | agent | Timeout of one model call |
| `KUBETRIAGE_LLM_MAX_TOKENS_PER_CALL` | `4096` | agent | Output cap of one call |
| `KUBETRIAGE_RULE_THRESHOLD` | `0.8` | triage | Rule confidence needed to skip the LLM |
| `KUBETRIAGE_COLLECT_TIMEOUT_MS` | `15000` | triage | Collection deadline |
| `KUBETRIAGE_SIMULATE_LLM_OUTAGE` | off | triage | Test switch (`1`/`true`) |

Server-only variables (`KUBETRIAGE_API_TOKEN`, `KUBETRIAGE_ALLOW_UNAUTHENTICATED`,
`KUBETRIAGE_NAMESPACES`, `KUBETRIAGE_MAX_TRIAGES_PER_HOUR`, `PORT`) are read in `server.ts`
([chapter 10](10-http-server.md#configuration)).

## Kubeconfig loading

[`loadKubeConfig({ context })`](../../src/collector/kubeconfig.ts) decides which cluster to talk
to. It never falls back to the kubeconfig's *current* context, because on a workstation that is
often a production cluster. It never writes the kubeconfig either.

```mermaid
flowchart TD
  S["loadKubeConfig(opts)"] --> A{"--context given?"}
  A -- yes --> U["kubeconfig file, that context"]
  A -- no --> B{"$KUBE_CONTEXT set?"}
  B -- yes --> U
  B -- no --> C{"KUBERNETES_SERVICE_HOST set?<br/>(running inside a pod)"}
  C -- yes --> IC["in-cluster service account"]
  C -- no --> X["KubeConfigError:<br/>name a context explicitly"]
  U --> V{"context exists?"}
  V -- no --> X
  V -- yes --> OK["{ kc, source }"]
  IC --> OK
```

## Errors

[`src/errors.ts`](../../src/errors.ts) holds the typed errors and two helpers:

| Name | Used for |
|------|----------|
| `MissingPermission { verb, resource, namespace? }` | An RBAC 403. The collector turns it into a `missing-permission` evidence item. |
| `KubeConfigError` | No usable kubeconfig or context. CLI exits 2; server returns 503 `cluster_unavailable`. |
| `CollectTimeout` | The collection deadline passed. |
| `apiStatus(err)` | Reads the HTTP status from a client-node error (duck-typed `.code`) |
| `errorMessage(err)` | First line of an error message, for evidence and logs |

The design rule: **only configuration errors stop a run**. Everything that happens *during* a run
(403, 404, API errors, timeouts, LLM failures) becomes evidence or a report flag.

## Logging

[`src/logger.ts`](../../src/logger.ts) is pino, JSON, with base field `service: "kubetriage"`.
`childLogger(traceId)` binds the trace id, so every line of one run can be found together. The
server uses Fastify's request id as the trace id (`requestIdLogLabel: "traceId"`).

The key log lines of a run:

| Message | Fields | Emitted by |
|---------|--------|------------|
| `rules evaluated` | target, items, rules status, reason, best | `triage.ts` |
| `agent step` | path `llm`, step, model, stopReason, token counts, costUsd, durationMs | `agent/index.ts` |
| `agent finished` / `agent fell back` | rootCause/reason, steps, tokens, costUsd, durationMs | `agent/index.ts` |
| `LLM provider unavailable` | path `fallback`, err | `triage.ts` |
| `triage complete` | path, rootCause, confidence, flags, tokens, costUsd, uncitedClaims, durationMs | `triage.ts` |
