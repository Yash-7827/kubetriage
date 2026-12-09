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
  run.ts                # deploys to kind, runs triage, scores
```

## Conventions
- TypeScript strict, ESM, Node 20. Zod for every external boundary (K8s data, LLM I/O, HTTP).
- Rules are pure: `(bundle: EvidenceBundle) => RuleResult | null`. No I/O inside rules.
- Logging: pino, JSON, include `traceId`. Log tokens, cost, path (`rules`|`llm`|`fallback`), durationMs.
- Tests: vitest. Every rule has unit tests built from fixture bundles in `test/fixtures/`.
- Errors: typed errors; RBAC `403` becomes `MissingPermission { verb, resource }` in the report.
- Small commits, conventional commit messages.

## Commands
- `npm run build` / `npm test` / `npm run lint`
- `make kind-up` — create the local cluster `kind-kubetriage`
- `make scenarios` — deploy every eval scenario
- `make eval` — run triage on every scenario and write `eval/results.md`

## Cluster safety
Only ever use the kube context `kind-kubetriage`. Before any kubectl command, check
`kubectl config current-context`. Never run kubectl against any other context.

## Workflow expectations
- For a feature: restate the requirement, list the files you'll touch, then implement, then
  run `npm test` and the relevant eval scenarios. Do not claim success without running them.
- If you are unsure about K8s API behaviour, say so and write a test instead of guessing.
- After a task, add one line to `docs/agent-log.md` if you made a mistake that was corrected.
