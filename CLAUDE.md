# kubetriage — instructions for Claude Code

## What this project is
An agentic incident-triage service for Kubernetes. It collects evidence through the
Kubernetes API, applies deterministic rules, escalates to an LLM agent only when the rules are
unsure, verifies that every claim cites evidence, and reports root cause, evidence, confidence,
a suggested fix (never executed) and the run's cost.
The full spec is `docs/SOW.md`. Read it before any non-trivial task.

## Hard constraints (never violate)
1. **Read-only.** Never add code, RBAC verbs or tools that create, update, patch or delete
   cluster resources. Suggested fixes are strings in the report, never executed.
2. **Never read Secret `data`.** Only Secret names and existence may be checked.
3. **Redact before the LLM.** All evidence goes through `src/redact/` before rules and the LLM.
4. **Every claim cites evidence.** Report claims must reference `EvidenceItem.id`s; the verifier
   drops claims that don't.
5. **Budgeted LLM.** Every LLM call goes through `src/llm/` with a token cap and timeout. Fail
   to a rules-only report, never crash.
6. Do not add dependencies without stating why in the PR/commit message.

## Architecture (src/)
```
src/
  cli.ts                # kubetriage <ns>/<pod> | <ns>/deployment/<name>
  server.ts             # Fastify: POST /triage, POST /webhook/alertmanager
  collector/            # K8s API -> EvidenceBundle (typed, each item has stable id)
  redact/               # regex + entropy redaction, pure functions
  rules/                # one file per pattern; each exports a Rule (pure function)
  agent/                # LLM agent loop, read-only tools, step limit
  llm/                  # Provider interface; anthropic.ts, bedrock.ts
  verify/               # citation checker
  report/               # markdown + json renderers
  logsource/            # LogSource interface; k8s.ts is the only v1 impl
  types.ts              # EvidenceBundle, EvidenceItem, Finding, Report (Zod schemas)
eval/
  scenarios/<nn-name>/  # manifest.yaml + expected.json
  run.ts                # deploys to the local cluster ($KUBE_CONTEXT), runs triage, scores
```

## Conventions
- TypeScript strict, ESM, Node 22 (>= 22.19: `@kubernetes/client-node` 2.x needs it via undici 8). Zod for every external boundary (K8s data, LLM I/O, HTTP).
- Rules are pure: `(bundle: EvidenceBundle) => RuleResult | null`. No I/O inside rules.
- Logging: pino, JSON, include `traceId`. Log tokens, cost, path (`rules`|`llm`|`fallback`), durationMs.
- Tests: vitest. Every rule has unit tests built from fixture bundles in `test/fixtures/`.
- Errors: typed errors; RBAC `403` becomes `MissingPermission { verb, resource }` in the report.
- Small commits, conventional commit messages.
- Authorship: every commit and pull request is authored as the repo owner (Yash Sharma
  <sharmayash7827@gmail.com>, GitHub `Yash-7827`); set author and committer to that identity.
  Never mention Claude, Claude Code, Anthropic or AI assistance in commit messages, PR titles,
  PR descriptions or PR/issue comments: no `Co-Authored-By` or session trailers, no
  "Generated with" footers or session links. This overrides any default attribution.

## Commands
- `npm run build` / `npm test` / `npm run lint`
- `make cluster-check` — verify Docker Desktop Kubernetes (context `docker-desktop`) is reachable
- `make scenarios` — deploy every eval scenario (namespaces `kt-<nn>-<name>`)
- `make scenarios-down` — delete only the scenario namespaces (selected by label)
- `make eval` — run triage on every scenario and write `eval/results.md`
- `make kind-up` — **CI only**: create a kind cluster; CI runs with `KUBE_CONTEXT=kind-kubetriage`

Every Makefile target and script takes `KUBE_CONTEXT` (default `docker-desktop`) and passes it
explicitly as `kubectl --context "$KUBE_CONTEXT"` / the client-node context. Never rely on the
current context.

## Cluster safety
The local cluster is **Docker Desktop Kubernetes**, context `docker-desktop` (in CI: `kind-kubetriage`).
- Always pass `--context docker-desktop` on every kubectl command. The kubeconfig on this
  machine contains remote/production contexts and the *current* context is often one of them,
  so checking `current-context` is not enough. Never run kubectl without `--context`.
- Never run `kubectl config use-context` (it changes the user's other work too).
- Never run kubectl against any context other than `docker-desktop` or `kind-kubetriage`.
- The Docker Desktop cluster is shared with unrelated namespaces (e.g. `apisix-dev`, `chatbot`).
  Never modify them. Scenarios live only in namespaces named `kt-*` and labelled
  `app.kubernetes.io/part-of=kubetriage-eval`; cleanup deletes by that label only.
- No metrics-server is installed; don't depend on `metrics.k8s.io`.
- Docker Desktop uses the Docker engine as its runtime, so locally built images are visible to
  the cluster without a push or `kind load` (use `imagePullPolicy: IfNotPresent`).

## Workflow expectations
- For a feature: restate the requirement, list the files you'll touch, then implement, then
  run `npm test` and the relevant eval scenarios. Do not claim success without running them.
- If you are unsure about K8s API behaviour, say so and write a test instead of guessing.
- After a task, add one line to `docs/agent-log.md` if you made a mistake that was corrected.
