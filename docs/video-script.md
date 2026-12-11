# kubetriage: video script (target ~10 min)

Covers the SOW §12 brief (problem framing, system design, tradeoffs, failure modes, live demo with
one failure case) and the Playbook Day 7 demo: one rules-path scenario, one LLM-path scenario and
the outage fallback.

Numbers marked **[fill in]** come from your own `make eval` run with the real LLM; CI uses canned
LLM answers, so do not quote CI figures as model accuracy.

## Before recording

- [ ] Docker Desktop Kubernetes running; `make cluster-check` passes.
- [ ] `npm ci && npm run build` done; `export KUBE_CONTEXT=docker-desktop`.
- [ ] `ANTHROPIC_API_KEY` exported (scene 4b needs the real model).
- [ ] `make scenarios` run **10 minutes before** recording, so every scenario has reached its
      failure state (crash loops need a few restarts).
- [ ] Do one full dry run of the three demo commands. If scene 4b is slow or wrong, re-record that
      scene; do not edit the output.
- [ ] Terminal: large font (≥ 18 pt), light theme, narrow prompt (`PS1='$ '`), history cleared.
- [ ] Tabs ready: README architecture diagram, `docs/decisions/`, `docs/agent-log.md`,
      the latest green CI run, `eval/results.md` from your real-LLM run.
- [ ] Close anything showing other kube contexts, namespaces (`apisix-dev`, `chatbot`), tokens or email.

## Timeline

| # | Scene | Time | Ends at |
|---|---|---|---|
| 1 | Problem | 0:45 | 0:45 |
| 2 | Design | 1:45 | 2:30 |
| 3 | Demo setup | 0:15 | 2:45 |
| 4 | Live demo (rules, LLM, outage) | 3:00 | 5:45 |
| 5 | Failure modes | 1:00 | 6:45 |
| 6 | Tradeoffs | 1:15 | 8:00 |
| 7 | Results and how it was built | 1:15 | 9:15 |
| 8 | Limits, v2, close | 0:45 | 10:00 |

---

## 1. Problem (0:00–0:45)

**Screen:** face cam or title card "kubetriage: agentic incident triage for Kubernetes".

> When a pod breaks, the on-call engineer runs the same five commands every time: describe the
> pod, read the events, pull the previous logs, check the rollout, check the node. It takes fifteen
> to thirty minutes, and most of the time the answer is one of a handful of known patterns: an
> OOM kill, a bad image tag, a missing Secret, a failing probe, an unschedulable pod, a bad rollout.
>
> kubetriage does that first pass in seconds. It collects the evidence through the Kubernetes API,
> tells you the most likely root cause, shows the evidence behind every claim, and suggests a fix,
> which it never executes. The goal from the spec is time-to-likely-cause under sixty seconds.

## 2. Design (0:45–2:30)

**Screen:** README architecture diagram. Point at each box as you say it.

> The pipeline has six stages.
>
> **Collect.** A read-only client builds a typed evidence bundle: the pod, its containers, events,
> logs, the owning ReplicaSet and Deployment, the node, quotas, and references to Secrets and
> ConfigMaps. Every item gets a stable id like `ev:container:pod/name`.
>
> **Redact.** Before anything else sees it, the bundle goes through a redactor: regex for known
> secret shapes, key-name rules for env vars and flags, and an entropy check for unknown tokens.
>
> **Rules.** Nine deterministic rules, one per pattern, each a pure function from bundle to
> finding. If the best rule is confident (0.8 or above), we're done: no LLM, no cost.
>
> **Agent.** Only when the rules are unsure does an LLM agent run. It gets the redacted bundle and
> the rule hints, and it can ask for more evidence through five read-only tools, under a step
> limit, a token budget, a dollar cap and a deadline.
>
> **Verify.** Every claim, from a rule or the model, must cite evidence ids that exist in this run.
> Uncited claims are dropped and the report says so.
>
> **Report.** Markdown for people, JSON for machines: root cause, confidence, cited claims, up to
> two alternative hypotheses, a suggested fix, the path taken, tokens, cost and duration.
>
> It runs as a CLI, or in the cluster as an HTTP service with an Alertmanager webhook, installed
> with a Helm chart whose RBAC is get and list only, with no access to Secrets.

## 3. Demo setup (2:30–2:45)

**Screen:** terminal.

```bash
kubectl --context docker-desktop get pods -A -l app.kubernetes.io/part-of=kubetriage-eval
```

> Twelve broken workloads, each in its own `kt-` namespace on Docker Desktop. Every command pins
> the context explicitly; kubetriage never uses the current context.

## 4. Live demo (2:45–5:45)

### 4a. Rules path: OOM kill (1:00)

```bash
node dist/cli.js kt-01-oom-killed/deployment/report-worker --context docker-desktop
```

**Screen:** scroll slowly through the report.

> Scenario one: the memory limit is too low. The rules path answers in about a hundred
> milliseconds: root cause `oom-killed`, confidence 0.85. Each claim has the evidence ids it
> relies on: the container's last state, OOMKilled with exit code 137, and its 32 MiB limit.
> The suggested fix raises the limit with `kubectl set resources`; it's text, nothing ran. At the
> bottom: path `rules`, zero tokens, zero dollars.

### 4b. LLM path: the probe is the symptom, the config is the cause (1:15)

```bash
node dist/cli.js kt-12-probe-config-mixed/deployment/gateway --context docker-desktop
```

> Scenario twelve is deliberately ambiguous. Readiness and liveness probes fail, so a liveness or
> readiness rule fires, but the real cause is a ConfigMap typo that makes nginx listen on 8081
> while the probes correctly check port 80. The rules aren't confident, so the agent runs.

**Screen:** point at the root cause, the claim that cites the ConfigMap evidence, and the Run table.

> The ConfigMap's content is already in the evidence (redacted, and readable only in namespaces
> the chart allows), so the agent sees `listen 8081` and answers
> `config-error-causes-probe-failure`, citing the ConfigMap, the container's probe ports and the
> probe events. The rule's
> answer is kept as an alternative hypothesis. This run took **[fill in: duration]**, used
> **[fill in: tokens]** tokens and cost **[fill in: $]**, under the five-cent cap.

### 4c. Failure case: the LLM is down (0:45)

```bash
node dist/cli.js kt-12-probe-config-mixed/deployment/gateway --context docker-desktop --simulate-llm-outage
```

> Same incident, but the LLM is unavailable. The flag takes the real fallback path: the agent call
> fails, and instead of crashing we return the rules-only report, flagged `llm_unavailable` and
> `ambiguous`. You still get the evidence and the best rule's hypothesis at lower confidence,
> clearly labelled as not a confident answer. The same check runs in CI against the server
> inside a kind cluster.

## 5. Failure modes (5:45–6:45)

**Screen:** SOW §8 table, or a slide with the rows below.

> The failure modes are designed in, not handled as an afterthought.
>
> - **LLM slow, down or rate-limited:** rules-only report, flagged, as you just saw.
> - **Budget hit:** the agent stops before a call it can't afford, and the report falls back to
>   the rules-only answer, flagged `budget_exhausted`.
> - **Model claims something not in the evidence:** the verifier drops it, lowers the confidence
>   and lists the removal in the report.
> - **Missing RBAC permission:** the report names the exact verb and resource, instead of a
>   stack trace.
> - **Pod already gone:** it falls back to the owner Deployment and recent events.
> - **Huge logs:** tail and size caps.
> - **Prompt injection in a log line:** the model's suggested fix is checked against an allow-list
>   of routine kubectl changes; anything destructive, chained or not kubectl is shown with a
>   warning and never as a runnable shell block.

## 6. Tradeoffs (6:45–8:00)

**Screen:** `docs/decisions/`, open each ADR title as you mention it.

> Five decisions, each written up as an ADR.
>
> **Rules before the LLM.** Most incidents are known patterns. Rules are instant, free, testable
> and deterministic; the LLM is reserved for the ambiguous cases. The cost is maintaining rules,
> and a rule can be confidently wrong, which is why rules are verified too and the eval measures
> them on a real cluster.
>
> **Read-only.** No write verbs, no exec, no Secret reads, and fixes are suggestions. It is less
> magical than auto-remediation, but nobody has to trust it with production write access. That
> is a v2 feature with approval gates.
>
> **Redaction before rules and the LLM.** One choke point, so nothing downstream can forget.
> Redaction can over-redact, so the rules are tested against redacted fixtures.
>
> **Kubernetes API, not cloud SDKs.** It runs the same on EKS, GKE, AKS, Docker Desktop and kind.
> We lose cloud-specific logs and metrics for now; that's the v2 log-adapter interface.
>
> **Provider abstraction.** Anthropic or Bedrock behind one interface with the budget enforced in
> one place, so a customer can keep data in their own AWS region.

## 7. Results and how it was built (8:00–9:15)

**Screen:** green CI run → eval summary; then `eval/results.md` from your real-LLM run; then
`docs/agent-log.md`.

> Every pull request runs the full eval on a kind cluster: deploy twelve scenarios, wait for each
> failure state, triage, score. The latest run: twelve of twelve correct root causes, every one on
> the expected path, zero uncited claims, rules p95 about a hundred milliseconds. CI replaces the
> model with canned answers, so that proves the pipeline, not the model. With the real model on
> Docker Desktop: **[fill in: correct/12, LLM-path p95, total cost]**.
>
> I built this with Claude Code, directed through a `CLAUDE.md` with the hard constraints, an
> add-rule command and a security-reviewer agent. The agent log records what it got wrong and the
> check I added. Two examples: the first real-cluster eval showed that test pods were missing the
> service-account volume every real pod has, which made two rules under-confident. And a
> whole-repo security review found the HTTP API was open by default, so it now fails closed
> without a token.

## 8. Limits, v2, close (9:15–10:00)

**Screen:** README limitations and v2 roadmap.

> Limits: twelve scenarios is a small eval; reports live in memory; and there are no metrics,
> because there's no metrics-server here. v2: approval-gated remediation with an audit log,
> cloud log adapters, Prometheus signals, Slack, and retrieval over past incidents.
>
> kubetriage turns the first fifteen minutes of an incident into a cited, budgeted report in
> seconds, never touches the cluster, and degrades to rules when the model doesn't answer.
> Thanks for watching; the repository has the README, ADRs and the agent log.

---

## If something goes wrong while recording

- **The LLM run is slow or answers wrongly:** keep the take if it is honest; say what happened and
  point to the verifier or fallback. Otherwise re-record scene 4b only.
- **A scenario is not in its failure state yet:** wait, or run
  `kubectl --context docker-desktop -n <ns> get pods -w` until it is.
- **Too long:** cut scene 5 to four bullets (outage, budget, verifier, RBAC) and scene 6 to three
  ADRs (rules first, read-only, redaction).
