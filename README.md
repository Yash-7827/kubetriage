# kubetriage

Read-only, evidence-cited incident triage for Kubernetes. See [`docs/SOW.md`](docs/SOW.md) for the full spec.

> Status: Day 1 scaffold. Triage logic is not implemented yet.

## Quick start (local, Docker Desktop)

Prerequisites: Node 20+, `kubectl`, Docker Desktop with Kubernetes enabled
(Settings → Kubernetes → Enable Kubernetes; context `docker-desktop`).

```bash
npm ci
npm run lint && npm run typecheck && npm test

make cluster-check     # verifies the docker-desktop context is reachable and Ready
make scenarios         # deploys the 12 broken workloads into kt-* namespaces
kubectl --context docker-desktop get pods -A -l app.kubernetes.io/part-of=kubetriage-eval
make scenarios-down    # deletes only the labelled kt-* namespaces
```

Every Makefile target passes `--context "$KUBE_CONTEXT"` explicitly (default `docker-desktop`) and
refuses any context other than `docker-desktop` or `kind-kubetriage`. Your current kube context is
never read or changed. CI uses kind (`KUBE_CONTEXT=kind-kubetriage make kind-up`).

## Eval scenarios

| # | Scenario | Expected root cause | Path |
|---|---|---|---|
| 01 | Memory limit too low | `oom-killed` | rules |
| 02 | Image tag does not exist | `image-pull-backoff` | rules |
| 03 | App exits: missing env var | `crashloop-exit` | rules |
| 04 | Missing Secret | `missing-secret` | rules |
| 05 | Missing ConfigMap key | `missing-configmap-key` | rules |
| 06 | Readiness probe on wrong port | `readiness-failing` | rules |
| 07 | Liveness kills slow-starting app | `liveness-restart` | rules |
| 08 | Pending: insufficient CPU | `unschedulable` | rules |
| 09 | Pending: nodeSelector mismatch | `unschedulable` | rules |
| 10 | Bad rollout, old ReplicaSet healthy | `bad-rollout` | rules |
| 11 | Wrong DB DNS name | `dependency-dns-misconfig` | llm |
| 12 | Probe failure caused by config error | `config-error-causes-probe-failure` | llm |
