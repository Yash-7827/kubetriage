# kubetriage — Claude Code playbook

## 0. One-time setup (≈30 min)

Prerequisites: Node 22.19+, Docker Desktop **with Kubernetes enabled** (Settings → Kubernetes →
Enable Kubernetes; context `docker-desktop`), `kubectl`, `git`, a GitHub account.
`kind` is only needed in CI (GitHub runners can't run Docker Desktop).

Give Docker Desktop at least 4 CPUs / 6 GB RAM (Settings → Resources).

```bash
# Claude Code
npm install -g @anthropic-ai/claude-code
claude --version

# Repo
mkdir kubetriage && cd kubetriage && git init
# Unzip this starter kit into the folder (CLAUDE.md, .claude/, docs/)
# Export the SoW doc as Markdown -> docs/SOW.md
echo "node_modules/\ndist/\n.env\n.env.*\ncoverage/" > .gitignore
git add . && git commit -m "chore: project instructions and SoW"

# LLM key (for the app, not for Claude Code). Never commit it.
echo "ANTHROPIC_API_KEY=..." > .env
```

Start Claude Code in the repo: `claude`. Run `/init` only if you want it to suggest
additions; **keep the provided CLAUDE.md** as the base.

## 1. How to work each session

1. **Plan first.** Press `Shift+Tab` to enter plan mode, paste the day's prompt, review the
   plan, correct it, then approve.
2. **Review every diff** before accepting. You will be questioned on this code in round 2.
3. **Before each commit:** run `/review`, then `npm test`.
4. **After each milestone:** run `/eval`, then commit `eval/results.md`.
5. **Every time you correct the agent,** add a row to `docs/agent-log.md`. If it's a
   recurring mistake, add a rule to `CLAUDE.md`. This file is your proof of
   "compound engineering".
6. Use `/clear` between unrelated tasks to keep context focused.
7. Commit often with clear messages: the git history is part of the story.

## 2. Day-by-day prompts

### Day 1 — scaffold, CI, Docker Desktop cluster, scenarios
```
Read CLAUDE.md and docs/SOW.md. Scaffold the project as described in CLAUDE.md:
TypeScript strict ESM on Node 22, vitest, eslint, pino, zod, fastify, @kubernetes/client-node.
Add a Makefile with KUBE_CONTEXT ?= docker-desktop and targets cluster-check (fail unless
that context is reachable and its node is Ready), scenarios, scenarios-down (delete only
namespaces labelled app.kubernetes.io/part-of=kubetriage-eval), eval, test, and kind-up
(CI only, cluster name kubetriage). Every kubectl call passes --context "$(KUBE_CONTEXT)".
Create the 12 eval scenarios from SOW section 9 under eval/scenarios/<nn-name>/ with
manifest.yaml (each in its own namespace kt-<nn>-<name>, labelled
app.kubernetes.io/part-of=kubetriage-eval) and expected.json
({ "rootCause": "<label>", "expectedPath": "rules"|"llm" }).
Add a GitHub Actions workflow: install, lint, test. Leave eval out of CI for now.
Do not write any triage logic yet. Show me the plan first.
```
Check: `make cluster-check && make scenarios`, then
`kubectl --context docker-desktop get pods -A -l app.kubernetes.io/part-of=kubetriage-eval`
shows all 12 failing as intended. (Scenario 8/9: the cluster has a single node, so request
more CPU than it has and use a nodeSelector no node matches.)

### Day 2 — types, collector, redactor
```
Implement src/types.ts (Zod schemas: EvidenceItem with stable id, EvidenceBundle, Finding,
Report), src/collector (pod, container states, events, current+previous log tail capped at
200 lines / 32KB, owner ReplicaSet/Deployment, rollout history, node conditions, quotas),
and src/redact (bearer tokens, JWTs, AWS keys, passwords in URLs/env-like lines, high-entropy
strings). Redaction must be pure and tested with seeded fake secrets.
RBAC 403s must become MissingPermission evidence, not crashes.
Write deploy/rbac.yaml with a read-only ClusterRole (get/list/watch only, no secrets data).
Add `kubetriage collect <ns>/<pod> --json` to dump a bundle. Save bundles from all 12
scenarios as test fixtures.
```

### Day 3 — rule engine
Use `/add-rule` once per pattern, for example:
```
/add-rule oom-killed container terminated with reason OOMKilled
/add-rule image-pull-backoff image cannot be pulled (bad tag or registry)
/add-rule missing-secret pod references a Secret that does not exist
/add-rule missing-configmap-key configmap or key referenced but absent
/add-rule readiness-failing readiness probe failing, container running
/add-rule liveness-restart liveness probe killing the container
/add-rule unschedulable pod Pending due to resources, selector or taints
/add-rule crashloop-exit container exits non-zero repeatedly with a clear log signal
/add-rule bad-rollout new ReplicaSet unhealthy while previous one healthy
```
Then:
```
Implement the rule engine: run all rules, return the highest-confidence result, and expose
a threshold (default 0.8). Below the threshold the result is "ambiguous".
```

### Day 4 — LLM layer and agent
```
Implement src/llm with a Provider interface (complete with tools, timeout, maxTokens,
returns usage and cost). Implement anthropic.ts (default) and bedrock.ts.
Implement src/agent: starts from the redacted bundle + rule hints, has read-only tools
(get_events, get_logs(previous, tail), get_owner, get_rollout_history, get_node_conditions),
max 6 steps, total token budget from config. Output must match the Finding schema with
evidence ids. On timeout/error/budget, return a fallback marker, never throw.
Test with a mocked provider first; then run scenarios 11 and 12 for real.
```

### Day 5 — verifier, reporter, fallback, metrics
```
Implement src/verify: every claim must cite existing evidence ids; drop or downgrade
uncited claims and record what was dropped. Implement report renderers (markdown, json)
with root cause, evidence, confidence, up to 2 alternatives, suggested kubectl fix
(text only), path, tokens, cost, durationMs. Wire the CLI and Fastify server
(POST /triage, POST /webhook/alertmanager). Add a simulated-LLM-outage flag and test that
it returns a rules-only report.
```

### Day 6 — eval in CI, Helm, docs
```
Implement eval/run.ts: for each scenario, wait for the failure state, run triage, score
against expected.json, write eval/results.md (accuracy, path, uncited claims, latency
p50/p95, cost). Add an eval job to CI using kind with KUBE_CONTEXT=kind-kubetriage (LLM scenarios use a recorded/mock
provider in CI). Add a Dockerfile (multi-stage, non-root) and a Helm chart using
deploy/rbac.yaml. Write README: problem, architecture diagram, quickstart, results table,
rules table, limitations, v2 roadmap. Write ADRs in docs/decisions/ for: rules-before-LLM,
read-only, redaction placement, K8s API over cloud SDKs, provider abstraction.
```

### Day 7 — polish and video
- Fresh clone test: `git clone … && make cluster-check scenarios eval` in < 15 min
- Run `/review` on the whole repo, then fix what it finds
- Record the demo: one rules-path scenario, one LLM-path scenario, and the outage fallback
- Push the public repo, email hiring@damcogroup.com

## 3. Rules for yourself
- Never accept code you can't explain line by line.
- If the agent "passes" something, run it yourself.
- Don't let scope creep in (UI, auto-fix): write it in the v2 roadmap instead.
- Keep `docs/agent-log.md` honest; it's your best interview material.
