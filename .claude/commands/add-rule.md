---
description: Add a new deterministic failure rule end to end
argument-hint: <pattern-name> <one-line description>
---
Add a new triage rule: $ARGUMENTS

Follow this contract exactly:
1. Restate the failure pattern and which K8s signals identify it (container state, reason,
   exit code, event reason/message). List what would make it a false positive.
2. Create `test/fixtures/<pattern>.json` (a redacted EvidenceBundle) for a positive case and
   at least one near-miss negative case.
3. Write failing unit tests in `test/rules/<pattern>.test.ts`.
4. Implement `src/rules/<pattern>.ts` as a pure function and register it in `src/rules/index.ts`.
   Every Finding must cite evidence ids.
5. Add an eval scenario `eval/scenarios/<nn>-<pattern>/manifest.yaml` + `expected.json`.
6. Run `npm test` and `make eval` for that scenario. Paste the results.
7. Add a row to the rules table in README.md.
Stop and ask if the pattern overlaps an existing rule.
