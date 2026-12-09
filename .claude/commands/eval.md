---
description: Run the eval suite and summarise regressions
---
1. Run `make cluster-check` (uses `KUBE_CONTEXT`, default `docker-desktop`). Stop if it fails.
   Never switch the current context; always pass `--context`.
2. Run `make eval`.
3. Compare `eval/results.md` with the previous committed version (`git diff eval/results.md`).
4. Summarise: accuracy, uncited-claim count, path per scenario, p95 latency, total cost.
5. For every failed scenario, give the likely reason and the file to change. Do not change code.
