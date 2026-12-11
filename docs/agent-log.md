# Agent log

What the coding agent got wrong during the build, how I caught it, and what I changed
(instruction, check or test) so it doesn't happen again.

| Date | Task | What the agent did wrong | How I caught it | Change made |
|---|---|---|---|---|
| 2026-12-09 | Day 2 redactor | Entropy check redacted `Kind/name` refs (e.g. `Pod/report-worker-…`) in every event summary, and a case-insensitive `Token` scheme ate the word "token" | Collector test asserting a secret-free bundle has zero redactions | Segment-aware entropy rule; case-sensitive schemes; both strings added to the must-not-redact test list |
| 2026-12-09 | Day 2 redactor | Skipped "identifier" keys (`id`, `type`, `kind`…) by name at any depth, so ConfigMap entries with those names bypassed redaction; also missed `DB_PASS=`, `--password x`, `redis://:pw@` | security-reviewer subagent on the diff, reproduced by hand | Skip only on structured schema fields, never inside ConfigMap data/labels; new patterns; a test per gap |
| 2026-12-09 | Day 2 collector | Imported `@kubernetes/client-node` 2.x, whose undici 8 needs Node >= 22.19, and only ran tests on Node 22 while the repo pinned Node 20: 4 test files and the CLI crashed on import | User ran the suite on Node 20 | Moved to Node 22 (.nvmrc, engines, @types/node, docs); verified the suite on 22.19.0, the declared floor |
| 2026-12-09 | Day 4 LLM agent | Sized the agent's cost budget against synthetic fixtures (~4k-token prompts) and shipped Opus 5.5 as default under the $0.05 cap; the real scenario 12 evidence was ~1.7x larger and the agent could not afford a single call | `make agent-eval` on Docker Desktop: budget_exhausted before step 1 | Default model is now Sonnet 5.5 (user's choice); a test pins that the default fits a real-sized prompt under $0.05 |
| 2026-12-11 | Day 6 eval | Synthetic test pods lacked the `kube-api-access-*` volume every real pod gets, so the collector counted `kube-root-ca.crt` as a mounted ConfigMap on real clusters: liveness/readiness rules dropped to 0.6 (scenario 07 missed the rules path) and a ConfigMap read was spent on the CA bundle | First real `make eval` on kind in CI | Collector ignores the injected CA ConfigMap; the fake `pod()` now adds that volume to every test pod, so fixtures match real clusters |
