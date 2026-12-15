# 8. Verifier, fix guard and reports

The verifier checks that every claim cites evidence that exists. It runs on **every path**: on
rule findings, on the agent's submission, and once more on the final answer. The fix guard flags
suggested fixes a reader should not paste as-is. The renderers turn the report into markdown for
people and JSON for machines.

| File | Role |
|------|------|
| [`src/verify/index.ts`](../../src/verify/index.ts) | `verifyFinding`, `verifyFindings`, `uncitedClaimCount` (pure) |
| [`src/verify/fix-guard.ts`](../../src/verify/fix-guard.ts) | `fixWarning(fix)` (pure) |
| [`src/report/markdown.ts`](../../src/report/markdown.ts) | `renderMarkdown`, escaping helpers |
| [`src/report/index.ts`](../../src/report/index.ts) | `renderJson`, `render(report, format)` |

## Where verification happens

```mermaid
flowchart LR
  RU["rules"] -- "claim() throws<br/>without ids" --> E1["engine check():<br/>VerifiedFindingSchema"]
  AG["agent"] --> CS["checkSubmission():<br/>verifyFindings vs known ids<br/>(reject → model retries)"]
  E1 --> FIN["triage finish():<br/>verifyFindings(chosen,<br/>bundle + agent evidence)"]
  CS --> FIN
  FIN --> REP["Report<br/>(ReportSchema.parse)"]
  REP --> JS["renderJson:<br/>ReportSchema.parse again"]
```

## `verifyFinding()`: one finding

```mermaid
flowchart TD
  F["finding with N claims"] --> L["for each claim"]
  L --> U["dedupe its ids; split into valid and unknown"]
  U --> V{"any valid id?"}
  V -- no --> D1["drop the claim<br/>droppedClaims: kind 'claim'<br/>reason 'no evidence cited' or<br/>'cites unknown evidence …'"]
  V -- yes --> K{"any unknown ids?"}
  K -- yes --> D2["keep claim with valid ids only<br/>droppedClaims: kind 'citation'<br/>'removed unknown evidence …; claim kept'"]
  K -- no --> KEEP["keep claim"]
  D1 & D2 & KEEP --> L
  L -- done --> Z{"any claims kept?"}
  Z -- no --> D3["drop the finding<br/>droppedClaims: kind 'finding'"]
  Z -- yes --> R{"claims removed?"}
  R -- yes --> DG["confidence × kept / total (2 decimals)<br/>downgraded: from → to"]
  R -- no --> SAME["confidence unchanged"]
  DG & SAME --> FX{"suggestedFix?"}
  FX -- yes --> W["fixWarning(fix) → fixWarning if risky"]
  FX -- no --> OUT["VerifiedFinding"]
  W --> OUT
```

Example: the agent submits 4 claims at confidence 0.9 and one claim cites only `ev:pod:made-up`.
That claim is dropped, the finding keeps 3 claims, and its confidence becomes
0.9 × 3/4 = 0.68 (rounded to 2 decimals). If the threshold is 0.8, the report is also flagged
`ambiguous`. Both the dropped claim and the downgrade are listed in the report.

## `verifyFindings()`: a finding and its alternatives

1. Verify the main finding.
2. For each alternative, in order: stop at 2 kept; skip one whose `rootCause` repeats the main
   one or an earlier alternative; verify it; keep it if it survives.
3. Return `{ finding, alternatives, dropped, downgraded }`.

`uncitedClaimCount(dropped)` counts entries of kind `claim`. It is the "uncited claims" metric:
the eval target is 0 ([chapter 12](12-eval-testing-ci.md)).

## Fix guard

Fixes are never executed, but an on-call engineer may paste one, and an LLM fix could be steered
by text in the evidence (a log line written to look like an instruction). The fix guard is an
**allow-list**: a fix passes only if it is prose, or one line of plain, routine kubectl. Otherwise
the fix is kept and the report shows a warning.

```mermaid
flowchart TD
  F["suggestedFix"] --> P["strip leading VAR=value prefixes from each line"]
  P --> C{"any line starts with a program?<br/>(kubectl, helm, sh, curl, rm, aws, python, …)"}
  C -- no --> PR["prose"]
  C -- yes --> M{"more than one line?"}
  M -- yes --> W1["warn: spans several lines"]
  M -- no --> K{"program is kubectl?"}
  K -- no --> W2["warn: is a `X` command"]
  K -- yes --> U{"contains a URL?"}
  U -- yes --> W3["warn: contains a URL"]
  U -- no --> S{"; & | ` &lt; &gt; $( ${ outside &lt;placeholders&gt;?"}
  S -- yes --> W4["warn: chains shell commands …"]
  S -- no --> PR
  PR --> E["for every 'kubectl' word in the text<br/>(command or quoted in prose)"]
  E --> V{"verb routine?"}
  V -- no --> W5["warn: not a routine change"]
  V -- yes --> X{"--force, --all, -A,<br/>--grace-period=0?"}
  X -- yes --> W6["warn: force or all-resources flag"]
  X -- no --> Y{"scale --replicas=0?"}
  Y -- yes --> W7["warn: scales to zero"]
  Y -- no --> I{"set image without a &lt;placeholder&gt;?"}
  I -- yes --> W8["warn: concrete image cannot be checked"]
  I -- no --> OK["no warning"]
```

Routine kubectl verbs:

| Verb | Allowed sub-verbs |
|------|-------------------|
| `get`, `describe`, `logs`, `top`, `explain`, `events` | any (read-only) |
| `edit`, `label`, `annotate`, `scale` | any (reviewable changes) |
| `rollout` | `undo`, `restart`, `status`, `history` |
| `set` | `resources`, `env`, `image` (image only with a `<placeholder>`) |
| `create` | `configmap`, `secret` |

The verb is read from its position after `kubectl` and its global flags (`-n shop`,
`--context=x`), so `kubectl logs web --previous` is not mistaken for anything else, and
`kubectl -n shop delete pod x` is caught.

## Markdown report

[`renderMarkdown(report)`](../../src/report/markdown.ts) produces these sections, in order:

```mermaid
flowchart TD
  H["# Triage: `target`"] --> FL["flags as quotes<br/>(+ LLM fallback message)"]
  FL --> RC{"finding?"}
  RC -- yes --> R1["## Root cause: `label`<br/>Confidence · Path · summary<br/>Evidence-backed claims (ids)<br/>Suggested fix (or Warning + text block)"]
  RC -- no --> R2["## Root cause: not determined"]
  R1 & R2 --> AL["## Alternative hypotheses (if any)"]
  AL --> EV["## Evidence (table of cited items)"]
  EV --> RM["## Removed by the verifier (if any)"]
  RM --> MP["## Missing permissions (if any)"]
  MP --> RUN["## Run: path · LLM · tokens · cost · duration · trace<br/>'kubetriage is read-only: nothing above was executed.'"]
```

Text from the cluster and the LLM is untrusted, so the renderer escapes it:

| Helper | Protects against |
|--------|------------------|
| `inline(s)` | Newlines (one line only), raw HTML (`&`, `<`, `>` escaped), links and images (`[` `]` escaped). An image link would make the viewer fetch a URL and could carry evidence out. |
| `cell(s)` | `inline` plus `\|`, so a table row cannot break |
| `code(s)` | Inline code with a fence longer than any backtick run inside |
| `block(s)` | Code blocks with a fence of at least 3, longer than any backtick run inside |

A fix with a warning is shown in a `text` block under a "Do not run it as-is" warning. A fix
without one is shown as `sh` (if it starts with `kubectl`) or `text`, with "not executed; review
before running".

## JSON report

`renderJson(report)` parses the report with `ReportSchema` again and pretty-prints it, so a
consumer always gets the documented shape ([chapter 2](02-data-model.md#the-report)). The server
returns it with `application/json`; `?format=markdown` returns `text/markdown`.
