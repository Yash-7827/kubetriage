# kubetriage handbook

This handbook explains how kubetriage works, from the whole system down to each module, flow and
rule. Every chapter has diagrams (Mermaid, which GitHub renders) and links to the source files it
describes, so you can read the explanation and the code side by side.

The product requirements are in [`docs/SOW.md`](../SOW.md) and the design decisions in
[`docs/decisions/`](../decisions/). This handbook describes the code as it is.

## Chapters

| # | Chapter | What it covers |
|---|---------|----------------|
| 1 | [System overview](01-system-overview.md) | What kubetriage does, the pipeline, the module map, one end-to-end run |
| 2 | [Data model](02-data-model.md) | Evidence items and ids, the bundle, findings, claims, the report |
| 3 | [Entry points and configuration](03-entry-points.md) | CLI, targets, configuration, errors, logging |
| 4 | [Collector](04-collector.md) | How evidence is read from the Kubernetes API: pods, deployments, references, RBAC, deadlines |
| 5 | [Redaction](05-redaction.md) | How secrets are removed before rules and the LLM see anything |
| 6 | [Rules engine and the 9 rules](06-rules.md) | The engine, confidence bands, and a decision diagram per rule |
| 7 | [LLM layer and agent](07-llm-and-agent.md) | Providers, pricing, the agent loop, budgets, tools, `submit_finding` |
| 8 | [Verifier, fix guard and reports](08-verify-and-report.md) | Citation checking, downgrades, risky-fix warnings, markdown/JSON |
| 9 | [Triage orchestrator](09-triage-orchestrator.md) | How `triage()` chooses the path and sets flags |
| 10 | [HTTP server](10-http-server.md) | Routes, auth, namespace allow-list, rate limits, the Alertmanager webhook |
| 11 | [Deployment](11-deployment.md) | Docker image, Helm chart, RBAC, NetworkPolicy |
| 12 | [Eval, tests, CI and Postman](12-eval-testing-ci.md) | The 12 scenarios, scoring, unit tests, the CI pipeline, the API collection |
| 13 | [Security model](13-security-model.md) | The hard constraints, where the code enforces each one and the tests that prove it |
| — | [Glossary](glossary.md) | Terms used across the code |

## How to read it

- **New to the project:** read chapters 1, 2 and 9 first. They give the whole picture: what goes
  in, what comes out, and how one run decides between rules and the LLM.
- **Changing a rule or adding one:** chapters 2, 5 and 6, then `/add-rule` in `.claude/commands/`.
- **Working on the LLM side:** chapters 7, 8 and 9.
- **Operating it:** chapters 3, 10 and 11.
- **Reviewing safety:** chapter 13, which links every constraint to its code and tests.

## Repository map

```mermaid
flowchart LR
  subgraph src["src/ (the service)"]
    direction TB
    entry["cli.ts · server.ts"]
    orch["triage.ts"]
    col["collector/ · logsource/"]
    red["redact/"]
    rul["rules/"]
    agt["agent/ · llm/"]
    ver["verify/"]
    rep["report/"]
    typ["types.ts · target.ts · config.ts · errors.ts · logger.ts"]
  end
  subgraph ev["eval/ (accuracy harness)"]
    scen["scenarios/01..12"]
    run["run.ts · lib.ts · mock-provider.ts"]
  end
  subgraph tst["test/ (vitest)"]
    fx["fixtures/ · helpers/"]
    ut["*.test.ts"]
  end
  subgraph dep["deploy/ + Dockerfile"]
    helm["helm/kubetriage"]
    rbac["rbac.yaml"]
  end
  pm["postman/"]
  ci[".github/workflows/ci.yml"]

  entry --> orch --> col & red & rul & agt & ver & rep
  run --> orch
  ut --> src
  ci --> tst & ev & dep & pm
```

| Path | Purpose |
|------|---------|
| [`src/cli.ts`](../../src/cli.ts) | `kubetriage <target>` and `kubetriage collect <target>` |
| [`src/server.ts`](../../src/server.ts) | Fastify HTTP API and Alertmanager webhook |
| [`src/triage.ts`](../../src/triage.ts) | The pipeline: collect, redact, rules, agent, verify, report |
| [`src/collector/`](../../src/collector/) | Kubernetes API reads into an evidence bundle |
| [`src/logsource/`](../../src/logsource/) | Container log reads (one implementation: the Kubernetes API) |
| [`src/redact/`](../../src/redact/) | Secret redaction (pure functions) |
| [`src/rules/`](../../src/rules/) | Rule engine and 9 deterministic rules |
| [`src/agent/`](../../src/agent/) | LLM agent loop, read-only tools, prompt, `submit_finding` |
| [`src/llm/`](../../src/llm/) | Provider interface, Anthropic and Bedrock, prices |
| [`src/verify/`](../../src/verify/) | Citation verifier and fix guard |
| [`src/report/`](../../src/report/) | Markdown and JSON renderers |
| [`src/types.ts`](../../src/types.ts) | Zod schemas for every data shape |
| [`eval/`](../../eval/) | Scenario manifests and the scoring harness |
| [`test/`](../../test/) | Unit and integration tests, fixtures, fakes |
| [`deploy/`](../../deploy/) | Helm chart and standalone RBAC |
| [`postman/`](../../postman/) | API collection and local environment |
