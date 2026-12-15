# 6. Rules engine and the 9 rules

Rules are deterministic, pure functions that recognise known failure patterns. They answer most
cases in milliseconds, for free, and with the same answer every time. The LLM is used only when
the rules are not confident ([chapter 9](09-triage-orchestrator.md)).

| File | Role |
|------|------|
| [`src/rules/types.ts`](../../src/rules/types.ts) | `Rule`, `RuleResult`, `CONFIDENCE` bands, `claim()` |
| [`src/rules/engine.ts`](../../src/rules/engine.ts) | `runRules()`: runs every rule, ranks results, decides confident or ambiguous |
| [`src/rules/registry.ts`](../../src/rules/registry.ts) | `RULES`: the ordered list of rules |
| [`src/rules/helpers.ts`](../../src/rules/helpers.ts) | Shared read-only queries over a bundle |
| `src/rules/<name>.ts` | One file per rule |

## The Rule contract

```ts
interface Rule {
  name: string;                      // = the rootCause it reports
  description: string;
  evaluate(bundle: RedactedEvidenceBundle): RuleResult | null;   // pure: no I/O, no clock
}
interface RuleResult { rule: string; finding: Finding }
```

- A rule returns `null` when its pattern is absent.
- `claim(text, ...ids)` builds a claim and **throws if it has no evidence id**, so a rule cannot
  make an uncited claim, even by mistake.
- The rule's `rootCause` must equal its `name`.

### Confidence bands

Rules do not invent numbers. They pick from `CONFIDENCE`:

| Band | Value | Meaning |
|------|-------|---------|
| `rollout` | 0.92 | A bad rollout: rolling back is the fix whatever the per-pod cause, so it outranks the per-pod rules |
| `clear` | 0.85 | The evidence names the cause directly (kubelet message, exit reason) |
| `likely` | 0.75 | Strong signal, but another cause could produce it |
| `partial` | 0.60 | The pattern matches, but the cause may lie elsewhere |
| `external` | 0.50 | The symptom is here, the cause is probably outside the pod |

With the default threshold of 0.8, `clear` and `rollout` answer on their own. `likely`, `partial`
and `external` go to the LLM, which gets the rule's finding as a hint.

## The engine

```mermaid
flowchart TD
  S["runRules(bundle, threshold)"] --> V["validateThreshold (0..1)"]
  V --> L["for each rule in RULES (registry order)"]
  L --> E["rule.evaluate(bundle)"]
  E -- throws --> ER["errors.push(rule, message)<br/>skip, never fatal"]
  E -- null --> L
  E -- result --> C{"check(): name matches,<br/>rootCause = name,<br/>VerifiedFindingSchema valid?"}
  C -- no --> ER
  C -- yes --> R["results.push"]
  ER --> L
  R --> L
  L -- done --> SO["stable sort by confidence, highest first<br/>(equal confidence keeps registry order)"]
  SO --> B{"best result?"}
  B -- none --> A1["ambiguous: no-match"]
  B -- "best < threshold" --> A2["ambiguous: below-threshold"]
  B -- "2nd has the same confidence" --> A3["ambiguous: tie"]
  B -- otherwise --> OK["confident"]
```

The outcome carries `best`, up to 2 `alternatives`, all `results` and the `errors`. A tie means
two different causes are equally strong: the engine does not pick one at random, it asks the LLM
(or, without the LLM, reports the best one with the `ambiguous` flag).

### Registry order

```mermaid
flowchart LR
  R1["bad-rollout"] --> R2["oom-killed"] --> R3["image-pull-backoff"] --> R4["missing-secret"] --> R5["missing-configmap-key"] --> R6["unschedulable"] --> R7["liveness-restart"] --> R8["readiness-failing"] --> R9["crashloop-exit"]
```

Order matters only for equal confidence. Overlaps between rules are excluded in the rules
themselves (for example, crashloop-exit skips OOM kills and liveness kills), and
[`test/rules/overlap.test.ts`](../../test/rules/overlap.test.ts) checks that each fixture matches only the rules
it should.

## Helpers

[`helpers.ts`](../../src/rules/helpers.ts) gives rules a small query language over the bundle:

| Helper | Returns |
|--------|---------|
| `ofKind(b, kind)` | All items of one kind, typed |
| `containers(b)` | App containers (not init) |
| `log(b, c, previous)` | The current or previous log item of a container |
| `podEvents(b, pod, reason?)` | Events about a pod, optionally by reason |
| `livenessKills(b, c)` | `Killing` events that say the liveness probe failed |
| `probeFailures(b, c, "Readiness"\|"Liveness")` | `Unhealthy` events starting with that probe kind |
| `probePort(handler)` / `probePortUndeclared(c, handler)` | Port a probe targets; whether the container declares it |
| `mountedConfigMaps(b)` | ConfigMap references mounted as volumes |
| `firstLine(text, re)` | First log line matching a pattern |
| `ageSeconds(b, time)` | Age relative to `bundle.collectedAt` (rules never read the clock) |
| `workloadOf(b, pod)` | `deployment/x` when known, for fix commands |

## The rules

Each section shows the decision logic and the evidence each claim cites.

### oom-killed

[`src/rules/oom-killed.ts`](../../src/rules/oom-killed.ts). The container was killed by the
kernel's OOM killer at its memory limit.

```mermaid
flowchart TD
  A["each app container"] --> B{"state or lastState<br/>terminated reason OOMKilled?"}
  B -- no --> N["next"]
  B -- yes --> C{"running and ready now?<br/>(recovered)"}
  C -- yes --> N
  C -- no --> F["finding 0.85 (clear)"]
  F --> CL["claims: reason + exit code [container]<br/>memory limit [container]<br/>restarts + BackOff [container, events]<br/>last log line [previous log]"]
  F --> FX["fix: kubectl set resources … --limits=memory=…"]
```

### image-pull-backoff

[`src/rules/image-pull-backoff.ts`](../../src/rules/image-pull-backoff.ts). The image cannot be
pulled. The cause comes from the kubelet's message, checked in order:

```mermaid
flowchart TD
  A["each container"] --> B{"waiting reason in<br/>ImagePullBackOff, ErrImagePull,<br/>InvalidImageName, ErrImageNeverPull?"}
  B -- no --> N["next"]
  B -- yes --> M["message = state message + Failed events"]
  M --> C1{"denied / unauthorized / 403?"}
  C1 -- yes --> D1["0.85 · private or missing repo<br/>fix: create secret docker-registry + imagePullSecrets"]
  C1 -- no --> C2{"manifest unknown / not found?"}
  C2 -- yes --> D2["0.85 · tag does not exist<br/>fix: set image … &lt;existing image:tag&gt;"]
  C2 -- no --> C3{"invalid reference format?"}
  C3 -- yes --> D3["0.85 · malformed reference"]
  C3 -- no --> C4{"rate limit / 429?"}
  C4 -- yes --> D4["0.6 · registry rate limit (outside the pod)"]
  C4 -- no --> C5{"timeout / DNS / refused?"}
  C5 -- yes --> D5["0.6 · registry unreachable"]
  C5 -- no --> D6["0.6 · unknown pull failure"]
```

"Denied" is checked before "not found" because Docker Hub answers a missing repository with
"does not exist or may require 'docker login'".

### missing-secret

[`src/rules/missing-secret.ts`](../../src/rules/missing-secret.ts). The pod references a Secret
(or a key in one) that does not exist. Secrets are never read, so the rule reads only what the
kubelet reported.

```mermaid
flowchart TD
  A["texts: Failed / FailedMount events<br/>+ container waiting messages"] --> B{"matches<br/>secret &quot;x&quot; not found?"}
  B -- yes --> F1["0.85 · Secret x missing<br/>fix: kubectl create secret generic x …"]
  B -- no --> C{"matches couldn't find key k<br/>in Secret x?"}
  C -- yes --> F2["0.85 · key k missing in Secret x<br/>fix: add key k to Secret x"]
  C -- no --> N["null"]
  F1 & F2 --> CL["claims cite the event / container<br/>and ev:ref:secret:x when present"]
```

### missing-configmap-key

[`src/rules/missing-configmap-key.ts`](../../src/rules/missing-configmap-key.ts). A referenced
ConfigMap, or a key in it, is missing. Two sources, the kubelet's own words first:

```mermaid
flowchart TD
  A["missing-configmap-key"] --> K{"kubelet message: configmap &quot;x&quot; not found<br/>or couldn't find key k in ConfigMap x?"}
  K -- yes --> F1["0.85 (clear) · fromKubelet"]
  K -- no --> R{"reference item: exists = false,<br/>or missingKeys not empty?"}
  R -- yes --> F2["0.75 (likely) · fromReferences"]
  R -- no --> N["null"]
  F1 & F2 --> H["claim: a near-match key exists?<br/>(case-insensitive, e.g. DB_HOST vs db_host)"]
  H --> FX["fix: kubectl edit configmap x,<br/>or create configmap x --from-literal=k=…"]
```

### unschedulable

[`src/rules/unschedulable.ts`](../../src/rules/unschedulable.ts). The scheduler cannot place the pod.

```mermaid
flowchart TD
  A["pod Pending, no nodeName,<br/>PodScheduled not True"] --> B{"reason Unschedulable or<br/>FailedScheduling events?"}
  B -- no --> N["null"]
  B -- yes --> C{"scheduler message matches"}
  C -- "Insufficient cpu/memory/…" --> D1["0.85 · claims: pod requests vs<br/>node allocatable [container, nodes]<br/>fix: lower requests or add capacity"]
  C -- "didn't match node selector/affinity" --> D2["0.85 · fix nodeSelector / affinity"]
  C -- "untolerated taint" --> D3["0.85 · add a toleration"]
  C -- "Too many pods" --> D4["0.85 · add nodes / maxPods"]
  C -- "PVC unbound / not found" --> D5["0.6 · check the PVC"]
  C -- "none of these" --> D6["0.75 · generic unschedulable"]
```

The collector lists nodes when a pod has no node, so the claims can compare requests with real
allocatable values.

### liveness-restart

[`src/rules/liveness-restart.ts`](../../src/rules/liveness-restart.ts). The kubelet keeps killing
the container because its liveness probe fails.

```mermaid
flowchart TD
  A["each container"] --> B{"Killing events:<br/>failed liveness probe?"}
  B -- no --> N["next"]
  B -- yes --> C["claims: kill count [events, container]<br/>restarts [container]<br/>probe failure message [Unhealthy events]<br/>last log line before the kill [previous log]"]
  C --> D{"probe port not declared<br/>by the container?"}
  D -- yes --> F1["0.85 · probe targets the wrong port<br/>fix: point livenessProbe at the app's port"]
  D -- no --> E{"port declared AND<br/>pod mounts ConfigMaps?"}
  E -- yes --> F2["0.6 · config may move the app's port<br/>(+ claim citing the ConfigMap refs)<br/>→ goes to the LLM"]
  E -- no --> F3["0.85 · slow start-up<br/>fix: add a startupProbe"]
```

The 0.6 branch is what sends scenario 12 to the LLM: the probe looks right, so the cause may be
in the mounted configuration, which needs reasoning across several pieces of evidence.

### readiness-failing

[`src/rules/readiness-failing.ts`](../../src/rules/readiness-failing.ts). The container runs but
its readiness probe keeps failing, so it never receives traffic.

```mermaid
flowchart TD
  A["container with readinessProbe,<br/>running, not ready"] --> B{"Readiness probe failed events,<br/>no liveness kills?"}
  B -- no --> N["next"]
  B -- yes --> C{"still starting?<br/>age &lt; initialDelay + period × threshold + 10 s<br/>AND failures &lt; failureThreshold"}
  C -- yes --> N
  C -- no --> D{"probe port undeclared?"}
  D -- yes --> F1["0.85 · wrong port"]
  D -- no --> E{"pod mounts ConfigMaps?"}
  E -- yes --> F2["0.6 · + ConfigMap claim → LLM"]
  E -- no --> F3["0.75 · probe keeps failing → LLM"]
```

The start-up window stops the rule firing on a pod that is simply still starting. Once
`failureThreshold` failures are recorded, the kubelet has marked the pod unready, so the rule
fires whatever the pod's age.

### crashloop-exit

[`src/rules/crashloop-exit.ts`](../../src/rules/crashloop-exit.ts). The container keeps exiting
non-zero. Confidence depends on what the log says.

```mermaid
flowchart TD
  A["each container"] --> B{"waiting CrashLoopBackOff, or<br/>terminated with restartCount &gt; 0?"}
  B -- no --> N["next"]
  B -- yes --> X{"exit 0, OOMKilled,<br/>or liveness kills?"}
  X -- yes --> N
  X -- no --> L["pick the log of the crashed run:<br/>between restarts → current log<br/>backing off → previous log"]
  L --> D{"log line matches"}
  D -- "DEPENDENCY: connection refused,<br/>no such host, ENOTFOUND, timeout …" --> F1["0.5 (external) · dependency outside the pod → LLM"]
  D -- "SELF_CONTAINED: not set, is required,<br/>invalid config, no such file, panic: …" --> F2["0.85 (clear) · the app's own config"]
  D -- "generic error / fatal / exception" --> F3["0.7 → LLM"]
  D -- "nothing useful" --> F4["0.6 (partial) → LLM"]
```

The dependency branch is deliberately below the threshold. "Connection refused" says the app
could not reach something, not *why*. Scenario 11 (wrong Service name) needs the LLM to connect
the log line to the DNS name in the env.

### bad-rollout

[`src/rules/bad-rollout.ts`](../../src/rules/bad-rollout.ts). The newest ReplicaSet is unhealthy
while an older one is still serving.

```mermaid
flowchart TD
  A["each deployment"] --> B["its ReplicaSets with a revision,<br/>newest first"]
  B --> C{"newest not fully ready AND<br/>an older one has ready pods?"}
  C -- no --> N["next"]
  C -- yes --> D{"failing containers in new pods<br/>OR Progressing=False<br/>ProgressDeadlineExceeded?"}
  D -- no --> N
  D -- yes --> F["0.92 (rollout)"]
  F --> CL["claims: new RS ready x/y [rs]<br/>old RS still ready [rs]<br/>stalled condition [deployment]<br/>image changed [both rs]<br/>failing container [containers]<br/>log line [log]"]
  F --> FX["fix: kubectl -n ns rollout undo<br/>deployment/x --to-revision=N"]
```

At 0.92 it outranks the per-pod rule that also matches (for example crashloop-exit at 0.85),
which then appears as an alternative. Rolling back is the fastest fix whatever the per-pod cause.

## Rule summary

| Rule | Trigger | Confidence | Typical fix |
|------|---------|------------|-------------|
| bad-rollout | new RS unhealthy, old RS ready | 0.92 | `rollout undo --to-revision` |
| oom-killed | `OOMKilled` | 0.85 | raise the memory limit |
| image-pull-backoff | pull waiting reasons | 0.85 / 0.6 | fix the tag or add `imagePullSecrets` |
| missing-secret | kubelet "secret not found / no key" | 0.85 | create the Secret or key |
| missing-configmap-key | kubelet message / reference check | 0.85 / 0.75 | add the key |
| unschedulable | `FailedScheduling` | 0.85 / 0.75 / 0.6 | lower requests, fix selector, add toleration |
| liveness-restart | liveness `Killing` events | 0.85 / 0.6 | fix the probe port, add a startupProbe |
| readiness-failing | readiness failures past start-up | 0.85 / 0.75 / 0.6 | fix the probe |
| crashloop-exit | non-zero exits | 0.85 / 0.7 / 0.6 / 0.5 | fix the config the log names |

## Adding a rule

Use `/add-rule` ([`.claude/commands/add-rule.md`](../../.claude/commands/add-rule.md)). In short:

1. Fixtures in `test/fixtures/` (a positive case and near-miss negatives).
2. Failing tests in `test/rules/<name>.test.ts`.
3. `src/rules/<name>.ts`, pure, every claim built with `claim()`; register it in `registry.ts`.
4. An eval scenario `eval/scenarios/<nn>-<name>/` with `manifest.yaml` and `expected.json`.
5. `npm test` and `make eval`.
