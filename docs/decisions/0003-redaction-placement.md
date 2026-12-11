# ADR 0003: Redact once, right after collection, before rules and the LLM

- Status: accepted
- Date: 2026-12-11

## Context

Logs, env values, ConfigMaps and events can hold tokens, passwords and keys. Evidence reaches the
rules, the LLM provider (a third party), the report, the logs and the HTTP response. Redacting at
each exit is easy to forget at one of them.

## Decision

Redaction happens once, in `redactBundle()` (`src/redact/`), directly after collection and
before anything else sees the bundle. The result has a type brand, `RedactedEvidenceBundle`; rules,
the agent and the LLM layer accept only that type, so un-redacted evidence cannot reach them
without an explicit cast. Evidence the agent fetches later through its tools goes through the same
function before it is given an id. Redaction uses regex patterns (private keys, JWTs, bearer tokens, AWS
access keys, vendor tokens, passwords in URLs, values of secret-looking env names) and a
Shannon-entropy check for random-looking strings, and counts what it removed per kind.

## Consequences

- Every downstream consumer, including the report and the CLI's `collect --json`, sees the same
  redacted data; there is one place to test and improve.
- Rules see `[REDACTED:...]` markers instead of values, which they never need.
- Over-redaction (a high-entropy but harmless value) is possible and accepted: it hides a detail,
  while under-redaction would leak a secret to a third party.
- The LLM still sees log text and could be prompted by it; the system prompt tells it to treat
  evidence as data, and the verifier drops claims it cannot tie to evidence.
