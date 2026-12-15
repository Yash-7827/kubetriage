# 11. Deployment

kubetriage runs as a CLI on a workstation, or as a server inside the cluster. This chapter covers
the container image, the Helm chart, the RBAC and the network policy.

## Deployment view

```mermaid
flowchart LR
  subgraph cluster["Kubernetes cluster"]
    subgraph ns["namespace: kubetriage"]
      SVC["Service kubetriage<br/>ClusterIP :8080"]
      POD["Pod kubetriage<br/>node dist/server.js<br/>uid 1000, read-only root FS"]
      SA["ServiceAccount kubetriage"]
      SEC[("Secrets you create:<br/>API token, LLM key")]
      NP["NetworkPolicy<br/>(optional, ingress only)"]
    end
    subgraph mon["namespace: monitoring"]
      AM["Alertmanager"]
    end
    subgraph apps["app namespaces"]
      W["workloads being triaged"]
      RB["RoleBinding → configmap-reader<br/>(only listed namespaces)"]
    end
    CR["ClusterRole kubetriage-readonly<br/>+ ClusterRoleBinding"]
    API[("API server")]
  end
  LLM[("Claude API / Bedrock")]
  AM -- "webhook + bearer token" --> SVC --> POD
  POD -- "as" --> SA
  SA -. bound .-> CR
  SA -. bound .-> RB
  POD -- "get / list" --> API
  API -. reads .-> W
  POD -- "HTTPS (escalations only)" --> LLM
  SEC -- env --> POD
  NP -. guards .-> POD
```

## Container image

[`Dockerfile`](../../Dockerfile), two stages on `node:22-alpine`:

```mermaid
flowchart LR
  subgraph build["stage: build"]
    A["npm ci"] --> B["copy tsconfig + src"] --> C["npm run build → dist/"] --> D["npm prune --omit=dev"]
  end
  subgraph run["stage: runtime"]
    E["package.json, node_modules, dist<br/>(owned by root, read-only to the app)"] --> F["USER 1000:1000"] --> G["ENTRYPOINT node<br/>CMD dist/server.js"]
  end
  D --> E
```

- Only production dependencies and compiled code are in the runtime image.
- Files are owned by root and not writable by uid 1000, so the process cannot change its own
  code, and the container works with `readOnlyRootFilesystem`.
- The same image runs the CLI: `docker run kubetriage node dist/cli.js --help`.

## Helm chart

[`deploy/helm/kubetriage/`](../../deploy/helm/kubetriage/)

| Template | Creates |
|----------|---------|
| `serviceaccount.yaml` | The ServiceAccount the RBAC binds to |
| `rbac.yaml` | `kubetriage-readonly` ClusterRole + binding; `configmap-reader` ClusterRole; a RoleBinding per `rbac.configMapReaderNamespaces` entry |
| `deployment.yaml` | The server: env from `config`, Secrets from `secretEnv`, probes on `/healthz`, locked-down security context. **Fails to render** without a `KUBETRIAGE_API_TOKEN` entry in `secretEnv`, unless `auth.allowUnauthenticated` is true. |
| `service.yaml` | ClusterIP on port 8080 |
| `networkpolicy.yaml` | When `networkPolicy.enabled`: ingress only from the release namespace or the `from` entries; egress left open (API server, LLM) |
| `NOTES.txt` | Post-install instructions |

Key values ([`values.yaml`](../../deploy/helm/kubetriage/values.yaml)):

| Value | Default | Purpose |
|-------|---------|---------|
| `image.repository` / `tag` | `kubetriage` / appVersion | Image |
| `rbac.configMapReaderNamespaces` | `[]` | Where ConfigMaps may be read (never cluster-wide) |
| `config.*` | provider, cost cap, threshold, hourly cap, namespaces, log level | Non-secret env vars |
| `secretEnv[]` | `[]` | `{ name, secretName, key }` → env var from a Secret you create (API token, `ANTHROPIC_API_KEY`) |
| `auth.allowUnauthenticated` | `false` | Local demos only |
| `networkPolicy.enabled` / `from` | `false` / `[]` | Who may call the API |
| `podSecurityContext` | non-root, uid/gid 1000, seccomp RuntimeDefault | |
| `securityContext` | no privilege escalation, read-only root FS, drop ALL capabilities | |
| `resources` | requests 50m / 128Mi, limit 512Mi | |

The chart never stores secret values: you create the Secrets, the chart references them.

Install example (from CI):

```bash
kubectl --context "$KUBE_CONTEXT" -n kubetriage create secret generic kubetriage-api --from-literal=token="$TOKEN"
```

```bash
helm install kubetriage deploy/helm/kubetriage --kube-context "$KUBE_CONTEXT" --namespace kubetriage \
  --set 'rbac.configMapReaderNamespaces={shop}' \
  --set 'secretEnv[0].name=KUBETRIAGE_API_TOKEN' --set 'secretEnv[0].secretName=kubetriage-api' --set 'secretEnv[0].key=token'
```

## RBAC

[`deploy/rbac.yaml`](../../deploy/rbac.yaml) is the standalone manifest; the chart's
`templates/rbac.yaml` mirrors it.

```mermaid
flowchart TD
  SA["ServiceAccount kubetriage"] --> CRB["ClusterRoleBinding"] --> CR["ClusterRole kubetriage-readonly"]
  CR --> R1["core: pods, nodes — get, list"]
  CR --> R2["core: pods/log — get"]
  CR --> R3["core: events, resourcequotas — list"]
  CR --> R4["apps: replicasets — get, list"]
  CR --> R5["apps: deployments — get"]
  SA --> RB1["RoleBinding in namespace A"] --> CMR["ClusterRole kubetriage-configmap-reader<br/>core: configmaps — get"]
  SA --> RB2["RoleBinding in namespace B"] --> CMR
```

What is deliberately **not** granted:

- No write verb (`create`, `update`, `patch`, `delete`, `deletecollection`), no `exec`, `attach`,
  `portforward`, `proxy`, `escalate`, `bind` or `impersonate`.
- No `secrets` at all, not even `list` (a list returns `data`).
- No cluster-wide ConfigMap read: ConfigMaps can hold credentials, so access is granted per
  namespace by choice. Without it, ConfigMap references show `exists: null` and a
  `missing-permission` item; the kubelet-message branch of
  [missing-configmap-key](06-rules.md#missing-configmap-key) still works.
- No `watch`: kubetriage reads once per run.

Tests that hold this in place:

| Test | Checks |
|------|--------|
| [`test/rbac.test.ts`](../../test/rbac.test.ts) | `deploy/rbac.yaml` grants exactly `REQUIRED_PERMISSIONS`, nothing more; no Secrets; ConfigMaps not in the ClusterRole bound cluster-wide |
| [`test/helm.test.ts`](../../test/helm.test.ts) | The rendered chart grants the same as `rbac.yaml`; it refuses to render without a token; security context and NetworkPolicy render as documented |
| [`test/readonly.test.ts`](../../test/readonly.test.ts) | The source calls no write or Secret API |

## Network policy

When `networkPolicy.enabled` is true, only pods in the release namespace (or the `from` entries,
for example Alertmanager's namespace) may connect. Egress is not restricted, because the
API server's address and the LLM endpoint differ per cluster.
