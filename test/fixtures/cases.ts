/**
 * Rule fixtures as Kubernetes-shaped objects. `build-rule-fixtures.ts` runs each case through the
 * real collector and redactor and writes `test/fixtures/<file>.json`. These are SYNTHETIC: modelled
 * on the eval scenarios and on kubelet/scheduler messages, not captured from a cluster (captured
 * bundles live in test/fixtures/scenarios/, written by `make fixtures`).
 */
import type { V1Probe } from "@kubernetes/client-node";
import type { TriageTarget } from "../../src/target.js";
import { at, deployment, event, FakeCluster, node, NS, pod, replicaSet } from "../helpers/fake-cluster.js";

export const COLLECTED_AT = new Date("2026-12-09T16:00:00Z");

export interface FixtureCase {
  /** File name without .json: `<pattern>` for the main positive, `<pattern>.<case>` otherwise. */
  file: string;
  description: string;
  target: TriageTarget;
  cluster: () => FakeCluster;
}

const httpProbe = (port: number, extra: Partial<V1Probe> = {}): V1Probe => ({ httpGet: { path: "/", port }, periodSeconds: 5, failureThreshold: 3, ...extra });
const status = (name: string, image: string, s: object) => ({ name, image, imageID: "", ready: false, restartCount: 0, ...s });
const podTarget = (name: string): TriageTarget => ({ kind: "pod", namespace: NS, name });
const deployTarget = (name: string): TriageTarget => ({ kind: "deployment", namespace: NS, name });

/** Deployment + ReplicaSet + one pod, the shape of every single-revision scenario. */
function workload(c: FakeCluster, dep: string, hash: string, suffix: string, spec: Parameters<typeof pod>[3], st: Parameters<typeof pod>[4]) {
  const image = spec.containers?.[0]?.image ?? "busybox:1.36.1";
  c.deployments.push(deployment(dep, { revision: 1, image }));
  c.replicaSets.push(replicaSet(dep, hash, { revision: 1, image }));
  c.pods.push(pod(dep, hash, suffix, spec, st));
  c.nodes.push(node("docker-desktop"));
  return `${dep}-${hash}-${suffix}`;
}

const backOff = (podName: string, container: string, count = 12) =>
  event("Pod", podName, "BackOff", `Back-off restarting failed container ${container} in pod ${podName}_${NS}(uid-pod)`, { count, at: 3000 });

// ---- 01 oom-killed --------------------------------------------------------------------------------

function oom(lastReason: string, exitCode: number, now: "crashloop" | "recovered"): () => FakeCluster {
  return () => {
    const c = new FakeCluster();
    const running = now === "recovered";
    const p = workload(
      c,
      "report-worker",
      "7d9f8c6b5",
      "x2kq9",
      {
        nodeName: "docker-desktop",
        containers: [
          { name: "worker", image: "busybox:1.36.1", command: ["sh", "-c", "echo 'loading report dataset into memory'; tail /dev/zero"], resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "32Mi" } } },
        ],
      },
      {
        phase: "Running",
        conditions: [{ type: "Ready", status: running ? "True" : "False" }],
        containerStatuses: [
          status("worker", "busybox:1.36.1", {
            ready: running,
            restartCount: running ? 1 : 6,
            state: running ? { running: { startedAt: at(60) } } : { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container=worker" } },
            lastState: { terminated: { reason: lastReason, exitCode, startedAt: at(30), finishedAt: at(32) } },
          }),
        ],
      },
    );
    if (!running) c.events.push(backOff(p, "worker"));
    c.logs.set(`${p}/worker:previous`, "loading report dataset into memory\n");
    if (running) c.logs.set(`${p}/worker:current`, "loading report dataset into memory\n");
    return c;
  };
}

// ---- 02 image-pull-backoff ----------------------------------------------------------------------------

function imagePull(waiting: { reason: string; message: string } | null, failed: string | null): () => FakeCluster {
  return () => {
    const c = new FakeCluster();
    const image = "nginx:1.27.3-does-not-exist";
    const p = workload(
      c,
      "web",
      "5f6d7c8b9",
      "k3m4n",
      { nodeName: "docker-desktop", containers: [{ name: "web", image, ports: [{ containerPort: 80 }] }] },
      {
        phase: "Pending",
        containerStatuses: [status("web", image, { state: waiting ? { waiting } : { waiting: { reason: "ContainerCreating" } } })],
      },
    );
    c.events.push(event("Pod", p, "Pulling", `Pulling image "${image}"`, { type: "Normal", count: 4, at: 10 }));
    if (failed) {
      c.events.push(
        event("Pod", p, "Failed", failed, { count: 4, at: 12 }),
        event("Pod", p, "Failed", "Error: ErrImagePull", { count: 4, at: 12 }),
        event("Pod", p, "BackOff", `Back-off pulling image "${image}"`, { type: "Normal", count: 20, at: 900 }),
      );
    }
    return c;
  };
}

// ---- 04 / 05 missing secret, missing configmap key ---------------------------------------------------------

function configError(kind: "secret" | "configmap-key" | "configmap" | "secret-key"): () => FakeCluster {
  return () => {
    const c = new FakeCluster();
    const isSecret = kind === "secret" || kind === "secret-key";
    const message = {
      secret: 'secret "db-credentials" not found',
      "secret-key": `couldn't find key password in Secret ${NS}/db-credentials`,
      configmap: 'configmap "app-config" not found',
      "configmap-key": `couldn't find key LOG_LEVEL in ConfigMap ${NS}/app-config`,
    }[kind];
    const env = isSecret
      ? [{ name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "db-credentials", key: "password" } } }]
      : [
          { name: "APP_MODE", valueFrom: { configMapKeyRef: { name: "app-config", key: "APP_MODE" } } },
          { name: "LOG_LEVEL", valueFrom: { configMapKeyRef: { name: "app-config", key: "LOG_LEVEL" } } },
        ];
    const dep = isSecret ? "orders-api" : "catalog";
    const p = workload(
      c,
      dep,
      "6c8f7b9d4",
      "abcde",
      { nodeName: "docker-desktop", containers: [{ name: "api", image: "busybox:1.36.1", command: ["sh", "-c", "echo started; sleep 3600"], env }] },
      { phase: "Pending", containerStatuses: [status("api", "busybox:1.36.1", { state: { waiting: { reason: "CreateContainerConfigError", message } } })] },
    );
    if (kind === "configmap-key") c.configMaps.push({ metadata: { name: "app-config", namespace: NS }, data: { APP_MODE: "production", log_level: "info" } });
    c.events.push(event("Pod", p, "Failed", `Error: ${message}`, { count: 9, at: 600 }));
    return c;
  };
}

// ---- 06 / 07 / 12 probes ---------------------------------------------------------------------------------------

/**
 * `threshold`: scenario 06 as triaged on kind: 14 s after start, failureThreshold (3) failures
 * recorded, so the kubelet has already marked the pod unready.
 */
function readiness(variant: "wrong-port" | "starting" | "threshold"): () => FakeCluster {
  return () => {
    const c = new FakeCluster();
    const probePort = variant === "starting" ? 80 : 8080;
    const startedAt = { "wrong-port": at(10), starting: new Date(COLLECTED_AT.getTime() - 8_000), threshold: new Date(COLLECTED_AT.getTime() - 14_000) }[variant];
    const p = workload(
      c,
      "frontend",
      "8a7b6c5d4",
      "f9g8h",
      { nodeName: "docker-desktop", containers: [{ name: "nginx", image: "nginx:1.27.3-alpine", ports: [{ containerPort: 80 }], readinessProbe: httpProbe(probePort) }] },
      {
        phase: "Running",
        conditions: [{ type: "Ready", status: "False", reason: "ContainersNotReady" }],
        containerStatuses: [status("nginx", "nginx:1.27.3-alpine", { started: true, state: { running: { startedAt } } })],
      },
    );
    const count = { "wrong-port": 340, starting: 1, threshold: 3 }[variant];
    c.events.push(
      event("Pod", p, "Unhealthy", `Readiness probe failed: Get "http://10.1.0.12:${probePort}/": dial tcp 10.1.0.12:${probePort}: connect: connection refused`, {
        count,
        at: { "wrong-port": 3000, starting: 3595, threshold: 3598 }[variant],
      }),
    );
    c.logs.set(`${p}/nginx:current`, "/docker-entrypoint.sh: Configuration complete; ready for start up\n");
    return c;
  };
}

function liveness(): FakeCluster {
  const c = new FakeCluster();
  const p = workload(
    c,
    "search-indexer",
    "9b8c7d6e5",
    "p0o9i",
    {
      nodeName: "docker-desktop",
      containers: [
        {
          name: "indexer",
          image: "busybox:1.36.1",
          ports: [{ containerPort: 8080 }],
          livenessProbe: httpProbe(8080, { initialDelaySeconds: 5, failureThreshold: 2 }),
        },
      ],
    },
    {
      phase: "Running",
      conditions: [{ type: "Ready", status: "False" }],
      containerStatuses: [
        status("indexer", "busybox:1.36.1", {
          restartCount: 5,
          state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 2m40s restarting failed container=indexer" } },
          lastState: { terminated: { reason: "Error", exitCode: 137, startedAt: at(2900), finishedAt: at(2945) } },
        }),
      ],
    },
  );
  c.events.push(
    event("Pod", p, "Unhealthy", 'Liveness probe failed: Get "http://10.1.0.13:8080/": dial tcp 10.1.0.13:8080: connect: connection refused', { count: 10, at: 2940 }),
    event("Pod", p, "Killing", "Container indexer failed liveness probe, will be restarted", { type: "Normal", count: 5, at: 2945 }),
    backOff(p, "indexer", 8),
  );
  c.logs.set(`${p}/indexer:previous`, "warming index cache (takes ~60s)\n");
  return c;
}

/** Scenario 12: nginx config (ConfigMap) listens on 8081, probes and containerPort say 80. */
function probeConfigMixed(): FakeCluster {
  const c = new FakeCluster();
  const p = workload(
    c,
    "gateway",
    "4d5e6f7a8",
    "z1x2c",
    {
      nodeName: "docker-desktop",
      containers: [
        {
          name: "nginx",
          image: "nginx:1.27.3-alpine",
          ports: [{ containerPort: 80 }],
          readinessProbe: httpProbe(80, { failureThreshold: 2 }),
          livenessProbe: httpProbe(80, { initialDelaySeconds: 10, periodSeconds: 10 }),
          volumeMounts: [{ name: "nginx-conf", mountPath: "/etc/nginx/conf.d/default.conf", subPath: "default.conf" }],
        },
      ],
      volumes: [{ name: "nginx-conf", configMap: { name: "gateway-nginx" } }],
    },
    {
      phase: "Running",
      conditions: [{ type: "Ready", status: "False" }],
      containerStatuses: [
        status("nginx", "nginx:1.27.3-alpine", {
          restartCount: 4,
          state: { running: { startedAt: at(3500) } },
          lastState: { terminated: { reason: "Completed", exitCode: 0, startedAt: at(3460), finishedAt: at(3495) } },
        }),
      ],
    },
  );
  c.configMaps.push({ metadata: { name: "gateway-nginx", namespace: NS }, data: { "default.conf": 'server {\n  listen 8081;\n  location / {\n    return 200 "ok\\n";\n  }\n}\n' } });
  c.events.push(
    event("Pod", p, "Unhealthy", 'Readiness probe failed: Get "http://10.1.0.14:80/": dial tcp 10.1.0.14:80: connect: connection refused', { count: 120, at: 3490 }),
    event("Pod", p, "Unhealthy", 'Liveness probe failed: Get "http://10.1.0.14:80/": dial tcp 10.1.0.14:80: connect: connection refused', { count: 12, at: 3492 }),
    event("Pod", p, "Killing", "Container nginx failed liveness probe, will be restarted", { type: "Normal", count: 4, at: 3495 }),
  );
  c.logs.set(`${p}/nginx:current`, "/docker-entrypoint.sh: Configuration complete; ready for start up\n");
  c.logs.set(`${p}/nginx:previous`, "/docker-entrypoint.sh: Configuration complete; ready for start up\n");
  return c;
}

// ---- 08 / 09 unschedulable ----------------------------------------------------------------------------------

function unschedulable(variant: "cpu" | "node-selector" | "container-creating"): () => FakeCluster {
  return () => {
    const c = new FakeCluster();
    const msg =
      variant === "cpu"
        ? "0/1 nodes are available: 1 Insufficient cpu. preemption: 0/1 nodes are available: 1 No preemption victims found for incoming pod."
        : "0/1 nodes are available: 1 node(s) didn't match Pod's node affinity/selector. preemption: 0/1 nodes are available: 1 Preemption is not helpful for scheduling.";
    const scheduled = variant === "container-creating";
    const p = workload(
      c,
      variant === "cpu" ? "ml-batch" : "gpu-inference",
      "3c4d5e6f7",
      "q8w7e",
      {
        ...(scheduled ? { nodeName: "docker-desktop" } : {}),
        ...(variant === "node-selector" ? { nodeSelector: { "kubetriage.io/pool": "gpu" } } : {}),
        containers: [{ name: "batch", image: "busybox:1.36.1", resources: { requests: { cpu: variant === "cpu" ? "64" : "10m", memory: "16Mi" } } }],
      },
      scheduled
        ? { phase: "Pending", conditions: [{ type: "PodScheduled", status: "True" }], containerStatuses: [status("batch", "busybox:1.36.1", { state: { waiting: { reason: "ContainerCreating" } } })] }
        : { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: msg }] },
    );
    if (!scheduled) c.events.push(event("Pod", p, "FailedScheduling", msg, { count: 7, at: 1200 }));
    else c.events.push(event("Pod", p, "Scheduled", `Successfully assigned ${NS}/${p} to docker-desktop`, { type: "Normal", at: 3590 }));
    return c;
  };
}

// ---- 03 / 11 crashloop-exit ---------------------------------------------------------------------------------

/**
 * `between-restarts`: the kubelet reports `terminated` (not yet `waiting: CrashLoopBackOff`) from
 * the moment the container exits until the back-off starts; on kind, scenario 03 is triaged here.
 * `first-run`: the same exit before any restart.
 */
function crashloop(
  previousLog: string,
  lastState: { reason: string; exitCode: number } = { reason: "Error", exitCode: 1 },
  moment: "backoff" | "between-restarts" | "first-run" = "backoff",
): () => FakeCluster {
  return () => {
    const c = new FakeCluster();
    const exited = { terminated: { ...lastState, startedAt: at(3590), finishedAt: at(3591) } };
    const state =
      moment === "backoff" ? { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container=api" } } : exited;
    const p = workload(
      c,
      "billing-api",
      "2b3c4d5e6",
      "m5n6b",
      { nodeName: "docker-desktop", containers: [{ name: "api", image: "busybox:1.36.1", env: [{ name: "LOG_LEVEL", value: "info" }] }] },
      {
        phase: "Running",
        conditions: [{ type: "Ready", status: "False" }],
        containerStatuses: [
          status("api", "busybox:1.36.1", {
            restartCount: { backoff: 7, "between-restarts": 2, "first-run": 0 }[moment],
            state,
            ...(moment === "first-run" ? {} : { lastState: { terminated: { ...lastState, startedAt: at(3300), finishedAt: at(3301) } } }),
          }),
        ],
      },
    );
    if (moment !== "first-run") c.events.push(backOff(p, "api", moment === "backoff" ? 30 : 2));
    if (moment === "first-run") c.logs.set(`${p}/api:current`, previousLog);
    else c.logs.set(`${p}/api:previous`, previousLog);
    if (moment === "between-restarts") c.logs.set(`${p}/api:current`, previousLog);
    return c;
  };
}

// ---- 10 bad-rollout -------------------------------------------------------------------------------------------

function rollout(variant: "bad" | "rolling" | "single"): () => FakeCluster {
  return () => {
    const c = new FakeCluster();
    const failing = variant === "bad";
    const single = variant === "single";
    const dep = deployment("checkout", { revision: single ? 1 : 2, changeCause: single ? "v1.9.0 initial release" : "v2.0.0 config format migration", ready: single ? 0 : 1, unavailable: 1 });
    if (dep.status) {
      dep.status.conditions = failing
        ? [
            { type: "Available", status: "True", reason: "MinimumReplicasAvailable", message: "Deployment has minimum availability." },
            { type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded", message: 'ReplicaSet "checkout-7f8e9d0c1" has timed out progressing.' },
          ]
        : [{ type: "Progressing", status: "True", reason: "ReplicaSetUpdated", message: 'ReplicaSet "checkout-7f8e9d0c1" is progressing.' }];
    }
    c.deployments.push(dep);
    const crash = {
      phase: "Running",
      conditions: [{ type: "Ready", status: "False" }],
      containerStatuses: [
        status("checkout", "nginx:1.27.3-alpine", {
          restartCount: 6,
          state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container=checkout" } },
          lastState: { terminated: { reason: "Error", exitCode: 1, startedAt: at(3300), finishedAt: at(3300) } },
        }),
      ],
    };
    const healthy = {
      phase: "Running",
      conditions: [{ type: "Ready", status: "True" }],
      containerStatuses: [status("checkout", "nginx:1.27.3-alpine", { ready: true, state: { running: { startedAt: at(5) } } })],
    };
    const fresh = {
      phase: "Pending",
      conditions: [{ type: "Ready", status: "False" }],
      containerStatuses: [status("checkout", "nginx:1.27.3-alpine", { state: { waiting: { reason: "ContainerCreating" } } })],
    };
    const spec = { nodeName: "docker-desktop", containers: [{ name: "checkout", image: "nginx:1.27.3-alpine", ports: [{ containerPort: 80 }], readinessProbe: httpProbe(80) }] };
    if (single) {
      c.replicaSets.push(replicaSet("checkout", "7f8e9d0c1", { revision: 1, ready: 0, changeCause: "v1.9.0 initial release", image: "nginx:1.27.3-alpine" }));
      c.pods.push(pod("checkout", "7f8e9d0c1", "n3w00", spec, crash));
      c.logs.set("checkout-7f8e9d0c1-n3w00/checkout:previous", 'checkout v1.9.0 loading /etc/checkout/config.yaml\ninvalid config: unknown field "listen_port" (did you mean "port"?)\n');
      c.events.push(backOff("checkout-7f8e9d0c1-n3w00", "checkout"));
    } else {
      c.replicaSets.push(
        replicaSet("checkout", "5a4b3c2d1", { revision: 1, ready: 1, changeCause: "v1.9.0 initial release", image: "nginx:1.27.3-alpine" }),
        replicaSet("checkout", "7f8e9d0c1", { revision: 2, ready: 0, changeCause: "v2.0.0 config format migration", image: "nginx:1.27.3-alpine" }),
      );
      c.pods.push(pod("checkout", "5a4b3c2d1", "0ld11", spec, healthy), pod("checkout", "7f8e9d0c1", "n3w00", spec, failing ? crash : fresh));
      c.logs.set("checkout-5a4b3c2d1-0ld11/checkout:current", "listening on :80\n");
      if (failing) {
        c.logs.set("checkout-7f8e9d0c1-n3w00/checkout:previous", 'checkout v2.0.0 loading /etc/checkout/config.yaml\ninvalid config: unknown field "listen_port" (did you mean "port"?)\n');
        c.events.push(backOff("checkout-7f8e9d0c1-n3w00", "checkout"));
      }
    }
    c.nodes.push(node("docker-desktop"));
    return c;
  };
}

// ---- the case list ----------------------------------------------------------------------------------------------

export const CASES: FixtureCase[] = [
  { file: "oom-killed", description: "scenario 01: CrashLoopBackOff, last termination OOMKilled (137)", target: podTarget("report-worker-7d9f8c6b5-x2kq9"), cluster: oom("OOMKilled", 137, "crashloop") },
  { file: "oom-killed.recovered", description: "near miss: one old OOM, container now Running and Ready", target: podTarget("report-worker-7d9f8c6b5-x2kq9"), cluster: oom("OOMKilled", 137, "recovered") },
  { file: "oom-killed.exit-137-not-oom", description: "near miss: exit 137 with reason Error (SIGKILL, not the OOM killer)", target: podTarget("report-worker-7d9f8c6b5-x2kq9"), cluster: oom("Error", 137, "crashloop") },

  {
    file: "image-pull-backoff",
    description: "scenario 02: tag does not exist (Docker Desktop engine message)",
    target: podTarget("web-5f6d7c8b9-k3m4n"),
    cluster: imagePull(
      { reason: "ImagePullBackOff", message: 'Back-off pulling image "nginx:1.27.3-does-not-exist"' },
      'Failed to pull image "nginx:1.27.3-does-not-exist": Error response from daemon: manifest for nginx:1.27.3-does-not-exist not found: manifest unknown: manifest unknown',
    ),
  },
  {
    file: "image-pull-backoff.unauthorized",
    description: "private registry without imagePullSecret",
    target: podTarget("web-5f6d7c8b9-k3m4n"),
    cluster: imagePull(
      { reason: "ErrImagePull", message: "pull access denied" },
      'Failed to pull image "nginx:1.27.3-does-not-exist": Error response from daemon: pull access denied for registry.example.com/web, repository does not exist or may require \'docker login\': denied: requested access to the resource is denied',
    ),
  },
  {
    file: "image-pull-backoff.rate-limited",
    description: "near miss: registry rate limit, the image is fine",
    target: podTarget("web-5f6d7c8b9-k3m4n"),
    cluster: imagePull(
      { reason: "ImagePullBackOff", message: 'Back-off pulling image "nginx:1.27.3-does-not-exist"' },
      'Failed to pull image "nginx:1.27.3-does-not-exist": toomanyrequests: You have reached your unauthenticated pull rate limit.',
    ),
  },
  { file: "image-pull-backoff.pulling", description: "near miss: image still being pulled, no failure yet", target: podTarget("web-5f6d7c8b9-k3m4n"), cluster: imagePull(null, null) },

  { file: "missing-secret", description: "scenario 04: env var from a Secret that does not exist", target: podTarget("orders-api-6c8f7b9d4-abcde"), cluster: configError("secret") },
  { file: "missing-secret.key", description: "Secret exists but lacks the referenced key", target: podTarget("orders-api-6c8f7b9d4-abcde"), cluster: configError("secret-key") },
  { file: "missing-configmap-key", description: "scenario 05: ConfigMap exists, key LOG_LEVEL does not", target: podTarget("catalog-6c8f7b9d4-abcde"), cluster: configError("configmap-key") },
  { file: "missing-configmap-key.configmap", description: "the whole ConfigMap is missing", target: podTarget("catalog-6c8f7b9d4-abcde"), cluster: configError("configmap") },

  { file: "readiness-failing", description: "scenario 06: readiness probe on 8080, container serves 80", target: podTarget("frontend-8a7b6c5d4-f9g8h"), cluster: readiness("wrong-port") },
  { file: "readiness-failing.threshold", description: "scenario 06 as seen on kind: 14 s after start, 3 failures (= failureThreshold)", target: podTarget("frontend-8a7b6c5d4-f9g8h"), cluster: readiness("threshold") },
  { file: "readiness-failing.starting", description: "near miss: container started 8 s ago, one probe failure", target: podTarget("frontend-8a7b6c5d4-f9g8h"), cluster: readiness("starting") },
  { file: "liveness-restart", description: "scenario 07: liveness kills an app that needs 60 s to start", target: podTarget("search-indexer-9b8c7d6e5-p0o9i"), cluster: liveness },
  { file: "probe-config-mixed", description: "scenario 12 (LLM path): probes fail because the ConfigMap makes nginx listen on 8081", target: podTarget("gateway-4d5e6f7a8-z1x2c"), cluster: probeConfigMixed },

  { file: "unschedulable", description: "scenario 08: requests 64 CPUs", target: podTarget("ml-batch-3c4d5e6f7-q8w7e"), cluster: unschedulable("cpu") },
  { file: "unschedulable.node-selector", description: "scenario 09: nodeSelector matches no node", target: podTarget("gpu-inference-3c4d5e6f7-q8w7e"), cluster: unschedulable("node-selector") },
  { file: "unschedulable.container-creating", description: "near miss: Pending but already scheduled (ContainerCreating)", target: podTarget("gpu-inference-3c4d5e6f7-q8w7e"), cluster: unschedulable("container-creating") },

  {
    file: "crashloop-exit",
    description: "scenario 03: exits 1, previous log names the missing env var",
    target: podTarget("billing-api-2b3c4d5e6-m5n6b"),
    cluster: crashloop("billing-api v2.3.1 starting\nFATAL: required env var DATABASE_URL is not set\n"),
  },
  {
    file: "crashloop-exit.dependency",
    description: "scenario 11 shape (LLM path): exits because a dependency's DNS name does not resolve",
    target: podTarget("billing-api-2b3c4d5e6-m5n6b"),
    cluster: crashloop(
      "orders-api starting; connecting to database orders-database:5432\nerror: database connection failed: wget: bad address 'orders-database:5432'\nfatal: could not initialise connection pool, exiting\n",
    ),
  },
  {
    file: "crashloop-exit.between-restarts",
    description: "scenario 03 as seen on kind: state terminated (exit 1) between restarts, before the back-off",
    target: podTarget("billing-api-2b3c4d5e6-m5n6b"),
    cluster: crashloop("billing-api v2.3.1 starting\nFATAL: required env var DATABASE_URL is not set\n", undefined, "between-restarts"),
  },
  {
    file: "crashloop-exit.first-run",
    description: "near miss: exited once, never restarted (not a loop yet)",
    target: podTarget("billing-api-2b3c4d5e6-m5n6b"),
    cluster: crashloop("billing-api v2.3.1 starting\nFATAL: required env var DATABASE_URL is not set\n", undefined, "first-run"),
  },
  { file: "crashloop-exit.oom", description: "near miss: the crash loop is OOM kills", target: podTarget("billing-api-2b3c4d5e6-m5n6b"), cluster: crashloop("starting\n", { reason: "OOMKilled", exitCode: 137 }) },

  { file: "bad-rollout", description: "scenario 10: revision 2 crash-loops, revision 1 still serving", target: deployTarget("checkout"), cluster: rollout("bad") },
  { file: "bad-rollout.rolling", description: "near miss: revision 2 pod still being created, deadline not reached", target: deployTarget("checkout"), cluster: rollout("rolling") },
  { file: "bad-rollout.single-revision", description: "near miss: only one revision; a plain crash loop", target: deployTarget("checkout"), cluster: rollout("single") },
];
