import { describe, expect, it } from "vitest";
import { looksRandom, redactBundle, redactText, shannonEntropy } from "../src/redact/index.js";
import type { EvidenceBundle } from "../src/types.js";
import { FakeSecrets } from "./helpers/fake-secrets.js";

const f = new FakeSecrets();

describe("redactText: seeded fake secrets are removed", () => {
  const jwt = f.jwt();
  const bearer = f.token(40);
  const akid = f.awsAccessKeyId();
  const awsSecret = f.awsSecretAccessKey();
  const dbPass = f.token(24);
  const apiKey = f.token(32);
  const clientSecret = f.token(28);
  const cliToken = f.token(30);
  const urlPass = f.token(18);
  const gh = f.githubToken();
  const hex = f.hexKey(40);
  const loose = f.token(44);
  const pem = f.privateKeyPem();

  const cases: Array<[string, string, string, string]> = [
    // [name, input, secret that must disappear, expected marker kind]
    ["JWT in a log line", `auth ok, session=${jwt} user=42`, jwt, "jwt"],
    ["Bearer header", `GET /v1/orders Authorization: Bearer ${bearer}`, bearer, "bearer"],
    ["AWS access key id", `using credentials ${akid} for s3`, akid, "aws-access-key"],
    ["AWS secret in env-like line", `aws_secret_access_key = ${awsSecret}`, awsSecret, "env-secret"],
    ["password in env line", `DB_PASSWORD=${dbPass}`, dbPass, "env-secret"],
    ["exported quoted api key", `export API_KEY="${apiKey}"`, apiKey, "env-secret"],
    ["JSON client_secret", `{"client_id":"web","client_secret":"${clientSecret}"}`, clientSecret, "env-secret"],
    ["CLI flag", `starting with --token=${cliToken} --port=8080`, cliToken, "env-secret"],
    ["YAML password with a dictionary word", "  password: hunter2horse", "hunter2horse", "env-secret"],
    ["password in a URL", `connecting to postgres://app:${urlPass}@orders-db:5432/orders`, urlPass, "url-password"],
    ["GitHub token", `GH token ${gh} loaded`, gh, "vendor-token"],
    ["bare hex API key", `signing with ${hex}`, hex, "high-entropy"],
    ["bare random token", `received ${loose} from upstream`, loose, "high-entropy"],
    ["PEM private key", `key loaded:\n${pem}\ndone`, "PRIVATE KEY-----\n", "private-key"],
  ];

  it.each(cases)("%s", (_name, input, secret, kind) => {
    const { text, counts } = redactText(input);
    expect(text).not.toContain(secret);
    expect(text).toContain(`[REDACTED:${kind}]`);
    expect(counts[kind as keyof typeof counts]).toBeGreaterThanOrEqual(1);
  });

  it("keeps the user and host of a URL, only the password goes", () => {
    expect(redactText(`postgres://app:${urlPass}@orders-db:5432/orders`).text).toBe(
      "postgres://app:[REDACTED:url-password]@orders-db:5432/orders",
    );
  });

  it("is idempotent: redacting redacted text changes nothing", () => {
    for (const [, input] of cases) {
      const once = redactText(input).text;
      const twice = redactText(once);
      expect(twice.text).toBe(once);
      expect(twice.counts).toEqual({});
    }
  });
});

describe("redactText: Kubernetes evidence is left intact", () => {
  const digest = "a".repeat(8) + f.hexKey(56);
  const containerId = f.hexKey(64);
  const keep = [
    "report-worker-7d9f8c6b5-x2kq9",
    "nginx:1.27.3-alpine",
    `docker.io/library/nginx@sha256:${digest}`,
    `containerd://${containerId}`,
    "3f1c2a9e-6b7d-4e8f-9a0b-1c2d3e4f5a6b",
    "2026-12-09T15:25:12.584331128Z",
    "Back-off restarting failed container worker in pod report-worker-7d9f8c6b5-x2kq9_kt-01-oom-killed",
    'Error: secret "db-credentials" not found',
    "couldn't find key LOG_LEVEL in ConfigMap kt-05-missing-configmap-key/app-config",
    "FATAL: required env var DATABASE_URL is not set",
    "0/1 nodes are available: 1 Insufficient cpu. preemption: 0/1 nodes are available: 1 No preemption victims found for incoming pod.",
    'Readiness probe failed: Get "http://10.1.0.12:8080/": dial tcp 10.1.0.12:8080: connect: connection refused',
    "wget: bad address 'orders-database:5432'",
    "LOG_LEVEL=info",
    "secretKeyRef db-credentials/password",
    "CreateContainerConfigError ProgressDeadlineExceeded FailedScheduling",
    'invalid config: unknown field "listen_port" (did you mean "port"?)',
    "kubernetes.io/change-cause: v2.0.0 config format migration",
    "password: null",
    // Kind/name references (a real false positive caught by the collector test).
    "Warning BackOff (x6) on Pod/report-worker-7d9f8c6b5-x2kq9: Back-off restarting failed container worker",
    "Normal SuccessfulCreate (x1) on ReplicaSet/checkout-6c8f7b9d42: Created pod",
    "apps/v1/namespaces/kt-10-bad-rollout/ReplicaSet/checkout-6c8f7b9d42",
    // The English word "token" is not an auth scheme.
    "auth token expired for request abcdefghij, refreshing",
  ];

  it.each(keep)("%s", (input) => {
    const { text, counts } = redactText(input);
    expect(text).toBe(input);
    expect(counts).toEqual({});
  });
});

describe("entropy heuristics", () => {
  it("scores random text above structured text", () => {
    expect(shannonEntropy(f.token(40))).toBeGreaterThan(shannonEntropy("aaaaabbbbbcccccddddd"));
    expect(shannonEntropy("")).toBe(0);
  });

  it("never flags lowercase Kubernetes names, however long", () => {
    expect(looksRandom("kt-09-unschedulable-node-selector-gpu-inference-5c9b7d")).toBe(false);
    expect(looksRandom("3f1c2a9e-6b7d-4e8f-9a0b-1c2d3e4f5a6b")).toBe(false);
  });

  it("flags mixed-class random tokens and long hex", () => {
    expect(looksRandom(f.token(24))).toBe(true);
    // Base64 with slashes is still caught: its segments are random.
    expect(looksRandom(`${f.token(12)}/${f.token(14)}/${f.token(10)}`)).toBe(true);
    expect(looksRandom(f.hexKey(40))).toBe(true);
    expect(looksRandom("CreateContainerConfigError")).toBe(false);
  });
});

describe("redactBundle", () => {
  const dbPass = f.token(24);
  const cmSecret = f.token(30);
  const logToken = f.token(40);
  const bundle: EvidenceBundle = {
    schemaVersion: 1,
    target: { kind: "pod", namespace: "kt-04-missing-secret", name: "orders-api-6c8f7b9d4-abcde" },
    collectedAt: "2026-12-09T15:00:00.000Z",
    durationMs: 12,
    redaction: { applied: false, counts: {} },
    items: [
      {
        id: "ev:container:orders-api-6c8f7b9d4-abcde/api",
        kind: "container",
        summary: "Container api in orders-api-6c8f7b9d4-abcde: waiting CreateContainerConfigError, ready=false, restarts=0",
        data: {
          pod: "orders-api-6c8f7b9d4-abcde",
          name: "api",
          init: false,
          image: "busybox:1.36.1",
          ready: false,
          restartCount: 0,
          state: { kind: "waiting", reason: "CreateContainerConfigError", message: 'secret "db-credentials" not found' },
          requests: { cpu: "10m" },
          limits: { memory: "32Mi" },
          ports: [],
          command: ["sh", "-c", "echo started"],
          env: [
            { name: "DB_PASSWORD", value: dbPass },
            { name: "LOG_LEVEL", value: "info" },
            { name: "DB_PASSWORD_REF", from: "secretKeyRef db-credentials/password" },
          ],
          envFrom: [],
        },
      },
      {
        id: "ev:configmap:app-config",
        kind: "configmap",
        summary: "ConfigMap app-config has keys: APP_MODE, SESSION_SECRET",
        data: { name: "app-config", data: { APP_MODE: "production", SESSION_SECRET: cmSecret }, truncatedKeys: [] },
      },
      {
        id: "ev:log:orders-api-6c8f7b9d4-abcde/api:previous",
        kind: "log",
        summary: "Previous log of orders-api-6c8f7b9d4-abcde/api (2 lines)",
        data: {
          pod: "orders-api-6c8f7b9d4-abcde",
          container: "api",
          previous: true,
          text: `started\ncalling upstream with Authorization: Bearer ${logToken}`,
          lineCount: 2,
          truncated: false,
        },
      },
    ],
  };

  const out = redactBundle(bundle);
  const json = JSON.stringify(out);

  it("removes every seeded secret, wherever it is", () => {
    for (const s of [dbPass, cmSecret, logToken]) expect(json).not.toContain(s);
  });

  it("judges env vars and ConfigMap entries by their key name", () => {
    const ctr = out.items[0];
    expect(ctr?.kind === "container" && ctr.data.env[0]).toEqual({ name: "DB_PASSWORD", value: "[REDACTED:env-secret]" });
    expect(ctr?.kind === "container" && ctr.data.env[1]).toEqual({ name: "LOG_LEVEL", value: "info" });
    // A reference is a name, not a value: kept.
    expect(ctr?.kind === "container" && ctr.data.env[2]?.from).toBe("secretKeyRef db-credentials/password");
    const cm = out.items[1];
    expect(cm?.kind === "configmap" && cm.data.data).toEqual({ APP_MODE: "production", SESSION_SECRET: "[REDACTED:env-secret]" });
  });

  it("keeps ids, names and messages the rules need", () => {
    expect(out.items.map((i) => i.id)).toEqual(bundle.items.map((i) => i.id));
    const ctr = out.items[0];
    expect(ctr?.kind === "container" && ctr.data.state.message).toBe('secret "db-credentials" not found');
  });

  it("records what it did and does not mutate the input", () => {
    expect(out.redaction.applied).toBe(true);
    expect(out.redaction.counts).toMatchObject({ "env-secret": 2, bearer: 1 });
    expect(JSON.stringify(bundle)).toContain(dbPass);
    expect(bundle.redaction.applied).toBe(false);
  });

  it("is idempotent on bundles", () => {
    const again = redactBundle(out);
    expect(again.items).toEqual(out.items);
  });
});
