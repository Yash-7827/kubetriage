# ADR 0002: Read-only and suggest-only

- Status: accepted
- Date: 2026-12-11

## Context

A triage tool runs during incidents, often with an LLM in the loop and often in production
clusters. Any write access (restart, rollback, scale, patch) would let a wrong conclusion, a bug or
a prompt injected through logs make an incident worse. Secrets are also readable through `get
secrets`, which returns their `data`.

## Decision

kubetriage never changes the cluster.

- RBAC (`deploy/rbac.yaml`, mirrored by the Helm chart) grants only `get` and `list` on what the
  collector reads, `get pods/log`, and nothing on Secrets. ConfigMaps are readable only in
  namespaces granted one by one with a RoleBinding, never cluster-wide.
- The code has no write calls: `test/readonly.test.ts` fails the build if `src/` calls a
  client-node create, replace, patch, delete, exec, attach or port-forward method, or reads a
  Secret. `test/rbac.test.ts` and `test/helm.test.ts` fail if the RBAC grants more than the
  collector uses.
- The LLM agent's tools are read-only and limited to the target's namespace.
- Suggested fixes are text in the report, never executed.
- A missing Secret is detected from container state and events, not by reading Secrets.

## Consequences

- A wrong answer costs reading time, never an outage.
- Remediation stays with a human or another, separately authorised system.
- Some evidence is out of reach (Secret contents, ConfigMaps in namespaces not granted); the
  report names the missing permission (`missingPermissions`) instead of guessing.
