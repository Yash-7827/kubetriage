---
description: Review the current diff against the project's hard constraints
---
Use the security-reviewer subagent to review `git diff` (staged and unstaged).
Then report, as a checklist with file:line references:
- Any write verb, mutating API call or exec added (constraint 1)
- Any Secret data access (constraint 2)
- Any path where evidence reaches rules/LLM without redaction (constraint 3)
- Any report claim without evidence ids (constraint 4)
- Any LLM call outside src/llm or without timeout/token cap (constraint 5)
- Missing tests for changed logic
Do not fix anything. Only report.
