# ADR 0001: Deterministic rules first, the LLM only when they are unsure

- Status: accepted
- Date: 2026-12-11

## Context

Most Kubernetes failures have a clear signature: `OOMKilled` with exit 137, `ImagePullBackOff`,
`CreateContainerConfigError` naming a missing Secret, `FailedScheduling`. An LLM can classify these,
but it costs money and seconds on every incident, can vary between runs, and can be wrong in ways
that are hard to test. Some incidents do combine signals in ways that fixed rules miss, for example
a ConfigMap that changes the port a probe checks (scenario 12) or a crash caused by a dependency's
DNS name (scenario 11).

## Decision

Every triage runs the deterministic rules first (`src/rules/`, pure functions over the redacted
evidence bundle). The rule engine returns the highest-confidence result. Only when it is
ambiguous (no match, best result below the threshold, default 0.8, or a tie at the top) does
triage escalate to the LLM agent, which receives the rule results as hints. Rules use fixed
confidence bands: 0.85 for a clear signal, 0.92 for a bad rollout, and 0.5 to 0.75 when the
pattern matches but the cause may lie elsewhere.

## Consequences

- Common failures cost $0 and need no network beyond the API server; 10 of the 12 eval scenarios
  are designed to be answered on the rules path (`eval/results.md` shows what actually happened).
- Rules are unit-tested against fixture bundles, including near-miss negatives, so their
  behaviour is reproducible and reviewable.
- The LLM handles the long tail, bounded by a step limit, a token budget, a dollar cap and a
  deadline (SOW §7). When it fails, the rules' best guess is still reported (`fallback`).
- The threshold is a tuning knob (`KUBETRIAGE_RULE_THRESHOLD`, `--threshold`): lower it to answer
  more from rules, raise it to escalate more.
- Adding a failure pattern means writing a rule with fixtures and tests (`/add-rule`), not
  editing a prompt.
