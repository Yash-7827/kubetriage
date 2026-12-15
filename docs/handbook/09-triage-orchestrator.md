# 9. Triage orchestrator

[`triage(target, deps, opts)`](../../src/triage.ts) is the pipeline. The CLI, the server and the
eval harness all call it. It decides which path a run takes, sets the report's flags, merges the
evidence, verifies the answer and builds the `Report`.

## Inputs

```ts
triage(target: TriageTarget, deps: TriageDeps, opts?: TriageOptions): Promise<Report>

TriageDeps = {
  reader: ClusterReader, logs: LogSource,     // cluster access (read-only)
  provider: () => Provider,                   // built lazily: only when the LLM is needed
  agent: AgentConfig,                         // steps, budgets, timeouts
}
TriageOptions = {
  threshold?: number,             // default 0.8
  collectTimeoutMs?: number,      // default 15000
  simulateLlmOutage?: boolean,
  llm?: "auto" | "off",           // "off" = --no-llm
  traceId?, logger?, now?,
}
```

The provider is a function so that a run the rules answer never constructs an LLM client (and
never needs credentials).

## Path decision

```mermaid
flowchart TD
  S["triage()"] --> C["collect → redactBundle → runRules"]
  C --> LG["log 'rules evaluated'"]
  LG --> Q{"rules.status"}
  Q -- confident --> P1["path = rules<br/>chosen = best + alternatives"]
  Q -- ambiguous --> O{"opts.llm = off?"}
  O -- yes --> P2["path = rules<br/>chosen = best (even below threshold)"]
  O -- no --> MP{"makeProvider()"}
  MP -- "simulateLlmOutage" --> OUT["outageProvider()"]
  MP -- "deps.provider() throws<br/>(bad config, no price)" --> P3["path = fallback<br/>flag llm_unavailable<br/>llm.provider = unknown"]
  MP -- ok --> AG["runAgent(bundle, hints = rules)"]
  OUT --> AG
  AG -- ok --> P4["path = llm<br/>chosen = agent finding + alternatives"]
  AG -- fallback --> P5["path = fallback<br/>flag = agent.flag<br/>chosen = rules' best"]
  P1 & P2 & P3 & P4 & P5 --> F["finish()"]
```

Note the `--no-llm` case: the path stays `rules` (the LLM was not *unavailable*, it was not
asked), and the `ambiguous` flag tells the reader the answer is below the threshold.

## `finish()`: building the report

```mermaid
flowchart TD
  A["evidence = bundle items ∪ agent-gathered items<br/>(first occurrence of each id wins)"] --> B["v = verifyFindings(chosen, evidence)"]
  B --> C{"path = llm and<br/>no finding survived?"}
  C -- yes --> D["path = fallback, flag llm_unavailable<br/>v = verifyFindings(rules' answer)<br/>(never report an uncited LLM answer)"]
  C -- no --> E
  D --> E["dropped = agent's dropped + v.dropped<br/>downgraded = agent's + v's"]
  E --> F{"no finding, OR confidence &lt; threshold,<br/>OR (rules tie AND path ≠ llm)?"}
  F -- yes --> G["flag ambiguous"]
  F -- no --> H
  G --> H["evidence in report = only items cited by<br/>the finding or an alternative"]
  H --> I["llm info: provider, model, steps, calls,<br/>outcome, reason/message (or null)"]
  I --> J["usage: input = uncached + cache read + cache write;<br/>output; costUsd"]
  J --> K["ReportSchema.parse(...)"]
  K --> L["log 'triage complete'"]
```

## Paths and flags at a glance

| Situation | path | flags | finding |
|-----------|------|-------|---------|
| A rule is confident | `rules` | — | the rule's |
| Rules unsure, agent answers ≥ threshold | `llm` | — | the agent's |
| Rules unsure, agent answers < threshold | `llm` | `ambiguous` | the agent's |
| Rules unsure, LLM down / error / timeout / refusal / step limit | `fallback` | `llm_unavailable` + `ambiguous` (if below threshold) | rules' best, or `null` |
| Rules unsure, budget spent | `fallback` | `budget_exhausted` (+ `ambiguous`) | rules' best, or `null` |
| Rules unsure, provider cannot be built | `fallback` | `llm_unavailable` (+ `ambiguous`) | rules' best |
| Rules tie, no LLM answer | `rules` or `fallback` | `ambiguous` (+ LLM flag) | first in registry order |
| `--no-llm`, rules unsure | `rules` | `ambiguous` | rules' best |
| Nothing matched and no LLM answer | `rules` / `fallback` | `ambiguous` | `null` |

## Sequence for each path

```mermaid
sequenceDiagram
  participant T as triage
  participant R as rules
  participant A as agent
  participant V as verify
  Note over T,V: Path "rules" (confident)
  T->>R: runRules
  R-->>T: confident: oom-killed 0.85
  T->>V: verifyFindings(rules' answer)
  V-->>T: verified
  Note over T,V: Path "llm"
  T->>R: runRules
  R-->>T: ambiguous: below-threshold
  T->>A: runAgent(hints)
  A-->>T: ok + gathered evidence
  T->>V: verifyFindings(agent answer, bundle ∪ gathered)
  V-->>T: verified
  Note over T,V: Path "fallback"
  T->>R: runRules
  R-->>T: ambiguous
  T->>A: runAgent(hints)
  A-->>T: fallback: llm_error (flag llm_unavailable)
  T->>V: verifyFindings(rules' best)
  V-->>T: verified (below threshold → ambiguous)
```

## Why this shape

- **Rules first.** Most incidents match a known pattern. Rules answer them in milliseconds with no
  cost, and the same input always gets the same answer.
- **LLM only for the hard cases.** Ambiguity is decided by explicit reasons (no-match,
  below-threshold, tie), not by guessing.
- **Never crash, never hide a failure.** Every failure of the LLM becomes a flagged rules-only
  report. The `llm` block of the report says what happened and why.
- **Verify the final answer, whoever produced it.** Even rule findings go through the verifier
  in `finish()`, against all evidence of the run.
