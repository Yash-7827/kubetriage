# Agent log

What the coding agent got wrong during the build, how I caught it, and what I changed
(instruction, check or test) so it doesn't happen again.

| Date | Task | What the agent did wrong | How I caught it | Change made |
|---|---|---|---|---|
| 2026-12-09 | Day 2 redactor | Entropy check redacted `Kind/name` refs (e.g. `Pod/report-worker-…`) in every event summary, and a case-insensitive `Token` scheme ate the word "token" | Collector test asserting a secret-free bundle has zero redactions | Segment-aware entropy rule; case-sensitive schemes; both strings added to the must-not-redact test list |
