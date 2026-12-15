# 10. HTTP server

[`src/server.ts`](../../src/server.ts) is a Fastify app that exposes triage over HTTP and accepts
Alertmanager webhooks. `buildServer(opts)` builds the app (tests inject a fake triage function,
token, clock and limits). Running the file starts it on `$PORT` (default 8080).

## Routes

| Method | Path | Auth | Result |
|--------|------|------|--------|
| GET | `/healthz` | none | `200 {"status":"ok"}` |
| POST | `/triage` | bearer | `200` report (JSON default, or `format: "markdown"`) |
| POST | `/webhook/alertmanager` | bearer | `202 { accepted[], skipped[] }`; triages run in the background |
| GET | `/reports/:traceId` | bearer | `200` a stored report (`?format=json\|markdown`), `404` if unknown |

`POST /triage` body (strict: unknown fields are rejected):

```json
{ "target": "shop/deployment/web", "format": "json", "simulateLlmOutage": false }
```

## Request pipeline

```mermaid
flowchart TD
  RQ["request"] --> ID["genReqId: random UUID<br/>(logged as traceId)"]
  ID --> AU{"onRequest: token configured<br/>and path ≠ /healthz?"}
  AU -- no --> RT["route"]
  AU -- yes --> TK{"sha256(Authorization) equals<br/>sha256('Bearer ' + token)?<br/>(timingSafeEqual)"}
  TK -- no --> E401["401 unauthorized"]
  TK -- yes --> RT
  RT --> TR["POST /triage"]
  RT --> WH["POST /webhook/alertmanager"]
  RT --> GR["GET /reports/:traceId"]
  RT --> HZ["GET /healthz"]
```

Comparing SHA-256 digests with `timingSafeEqual` makes the check constant-time whatever the
lengths of the two strings.

## `POST /triage`

```mermaid
flowchart TD
  A["body"] --> B{"TriageBody valid?"}
  B -- no --> E400["400 bad_request"]
  B -- yes --> C{"parseTarget ok?"}
  C -- no --> E400
  C -- yes --> S["start(target, traceId)"]
  S --> N{"namespace in<br/>KUBETRIAGE_NAMESPACES?<br/>(if set)"}
  N -- no --> E403["403 forbidden_namespace"]
  N -- yes --> D{"same target already running?"}
  D -- yes --> E409["409 in_progress"]
  D -- no --> F{"in-flight ≥ 4?"}
  F -- yes --> E429a["429 busy<br/>Retry-After: 10"]
  F -- no --> H{"triages started in<br/>the last hour ≥ max?"}
  H -- yes --> E429b["429 rate_limited<br/>Retry-After: seconds until<br/>the oldest one leaves the window"]
  H -- no --> RUN["record start time; run triage;<br/>store report (last 100)"]
  RUN -- report --> OK["200 report (json or markdown)"]
  RUN -- KubeConfigError --> E503["503 cluster_unavailable"]
  RUN -- other error --> E500["500 triage_failed + traceId"]
```

The hourly cap bounds LLM spend: at most `KUBETRIAGE_MAX_TRIAGES_PER_HOUR` ×
`KUBETRIAGE_AGENT_MAX_COST_USD` per hour (60 × $0.05 = $3 with the defaults).

### Concurrency state

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Running: start(target) passes the checks<br/>inFlight.set(target)
  Running --> Running: same target → 409<br/>4 running → 429 busy
  Running --> Stored: triage resolves<br/>reports.set(traceId) (keep last 100)
  Running --> Failed: triage rejects
  Stored --> Idle: inFlight.delete(target)
  Failed --> Idle: inFlight.delete(target)
```

- `inFlight` maps a target label to its running promise, so one target is never triaged twice
  at once.
- `recent` holds start times within the last hour (a rolling window).
- `reports` keeps the last 100 reports for `GET /reports/:traceId`. They are in memory: a restart
  clears them, and each replica has its own.

## `POST /webhook/alertmanager`

Alertmanager's webhook (payload version 4) can carry many alerts. The server accepts what it can,
answers `202` at once, and runs the triages in the background.

```mermaid
sequenceDiagram
  autonumber
  participant AM as Alertmanager
  participant S as server
  participant T as triage (background)
  AM->>S: POST /webhook/alertmanager {alerts: [...]}
  S->>S: validate payload (≤ 1000 alerts)
  loop each alert
    alt status ≠ firing
      S->>S: skipped: "status resolved"
    else no namespace + pod/deployment labels
      S->>S: skipped: "no namespace with pod or deployment label"
    else target already seen in this payload
      S->>S: ignore (deduplicated)
    else 10 targets already accepted
      S->>S: skipped: "more than 10 targets in one webhook"
    else start() refuses (namespace, duplicate, busy, rate limit)
      S->>S: skipped with the reason
    else
      S->>T: start(target, new traceId)
      S->>S: accepted: {target, traceId}
    end
  end
  S-->>AM: 202 {accepted, skipped}
  T-->>S: report stored under traceId
  Note over AM,S: fetch later with GET /reports/:traceId
```

`alertTarget(alert)` reads the `namespace` label plus `pod` (preferred) or `deployment`. Each
background triage logs with its own `traceId`, the alert name and the webhook's request id.

## Configuration

| Variable | Default | Meaning |
|----------|---------|---------|
| `PORT` | 8080 | Listen port (host `0.0.0.0`) |
| `KUBETRIAGE_API_TOKEN` | — | Bearer token. **Required** unless the next variable is `true`. |
| `KUBETRIAGE_ALLOW_UNAUTHENTICATED` | unset | `true` runs without auth (local demos only; a warning is logged) |
| `KUBETRIAGE_NAMESPACES` | all | Comma-separated allow-list of namespaces |
| `KUBETRIAGE_MAX_TRIAGES_PER_HOUR` | 60 | Rolling hourly cap on triages started |
| `LOG_LEVEL` | info | pino log level |

Plus all the pipeline variables of [chapter 3](03-entry-points.md#configuration).

**Fail closed.** `apiTokenFromEnv()` throws if there is no token and unauthenticated mode is not
explicitly enabled, and `buildServer()` uses it by default. So a forgotten token stops the server
at start-up instead of leaving an open API that returns logs and spends LLM money.

## Lifecycle

```mermaid
sequenceDiagram
  participant K as Kubernetes
  participant P as process
  participant A as Fastify app
  P->>P: apiTokenFromEnv() (exit 1 if missing)
  P->>A: buildServer({ apiToken })
  P->>A: listen(PORT, 0.0.0.0)
  K->>P: SIGTERM (rollout, eviction)
  P->>A: app.close(): stop accepting requests
  P->>A: triageIdle(): wait for running triages<br/>(bounded by collect and agent deadlines)
  P->>P: exit 0
```

The first real request builds the cluster reader and loads the configuration once
(`realTriage()` caches them), so `/healthz` works even before the cluster is reachable.
