# Glossary

| Term | Meaning | Where |
|------|---------|-------|
| **Target** | What to triage: a pod or a deployment in a namespace | [`target.ts`](../../src/target.ts) |
| **Evidence item** | One fact from the cluster, with a stable id, a kind, a one-line summary and typed data | [`types.ts`](../../src/types.ts) |
| **Evidence id** | `ev:<kind>:<key>`, e.g. `ev:container:web-1/app`; what claims cite | [chapter 2](02-data-model.md#evidence-ids) |
| **Bundle** | All evidence of one run, plus target, timing and redaction counts | `EvidenceBundle` |
| **Redacted bundle** | A bundle that went through `redactBundle()`; a type brand | `RedactedEvidenceBundle` |
| **Reference** | A pod's use of a Secret or ConfigMap (by name), and whether it exists | `reference` items |
| **Rule** | A pure function that recognises one failure pattern | [`src/rules/`](../../src/rules/) |
| **Confidence band** | The fixed values rules use: 0.92, 0.85, 0.75, 0.6, 0.5 | `CONFIDENCE` |
| **Threshold** | Confidence a rule needs to answer without the LLM (0.8) | `KUBETRIAGE_RULE_THRESHOLD` |
| **Confident / ambiguous** | Engine outcome; ambiguous reasons are `no-match`, `below-threshold`, `tie` | [`engine.ts`](../../src/rules/engine.ts) |
| **Hint** | A rule result passed to the agent when the engine is ambiguous | [`prompt.ts`](../../src/agent/prompt.ts) |
| **Agent** | The bounded LLM loop that investigates ambiguous cases | [`agent/index.ts`](../../src/agent/index.ts) |
| **Provider** | The LLM client interface: Anthropic, Bedrock, mock or outage | [`llm/types.ts`](../../src/llm/types.ts) |
| **Step** | One model call in the agent loop (max 6) | |
| **Tool** | A read-only function the model can call (`get_events`, `get_logs`, …) | [`tools.ts`](../../src/agent/tools.ts) |
| **`submit_finding`** | The only way the agent answers | [`finding.ts`](../../src/agent/finding.ts) |
| **Finding** | Root cause, summary, confidence, claims, suggested fix | `FindingSchema` |
| **Claim** | One statement plus the evidence ids that support it | `ClaimSchema` |
| **Verified finding** | A finding whose every claim cites existing evidence | `VerifiedFindingSchema` |
| **Dropped claim** | A claim, citation or finding the verifier removed, with the reason | `DroppedClaimSchema` |
| **Downgrade** | A confidence reduction after claims were dropped (× kept / total) | `DowngradeSchema` |
| **Uncited claims** | Count of dropped claims of kind `claim`; eval target 0 | `uncitedClaimCount` |
| **Fix warning** | Why a suggested fix should not be pasted as-is | [`fix-guard.ts`](../../src/verify/fix-guard.ts) |
| **Path** | Which stage produced the answer: `rules`, `llm`, `fallback` | `TriagePathSchema` |
| **Fallback** | The rules' answer after the LLM failed; flagged | [chapter 9](09-triage-orchestrator.md) |
| **Flags** | `ambiguous`, `llm_unavailable`, `budget_exhausted` | `ReportFlagSchema` |
| **Trace id** | Id of one run; in logs and the report; used by `GET /reports/:traceId` | |
| **Scenario** | A deliberately broken workload used by the eval | [`eval/scenarios/`](../../eval/scenarios/) |
| **Failure state** | The condition (`waitFor`) a scenario must reach before triage | `failureReached` |
| **Canned answer** | A recorded agent answer replayed in CI (`llm-mock.json`) | [`eval/mock-provider.ts`](../../eval/mock-provider.ts) |
