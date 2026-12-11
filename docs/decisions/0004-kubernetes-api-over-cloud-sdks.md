# ADR 0004: Collect through the Kubernetes API, not cloud provider SDKs

- Status: accepted
- Date: 2026-12-11

## Context

Evidence could also come from cloud services: CloudWatch or Cloud Logging, managed node group
APIs, load balancer health. That would need a different SDK, credential model and permission set
for each of GKE, EKS and AKS, and would not work at all on Docker Desktop or kind, where the eval
runs.

## Decision

The collector uses only the Kubernetes API through `@kubernetes/client-node`: pods, containers,
events, logs, ReplicaSets, Deployments, nodes, ResourceQuotas and ConfigMaps. Logs go through a
`LogSource` interface whose only v1 implementation reads `pods/log`.

## Consequences

- The same code and the same RBAC run on GKE, EKS, AKS, Docker Desktop and kind (SOW §7
  portability); the eval cluster is representative.
- Credentials are a kubeconfig context or the pod's ServiceAccount; no cloud IAM setup.
- Logs are limited to what the kubelet keeps (current and previous container), tail- and
  size-capped. Older logs, node-level and control-plane signals, and cloud resources (load
  balancers, IAM, managed databases) are out of reach. A `LogSource` for Loki, CloudWatch or
  Cloud Logging is the extension point (v2 roadmap).
