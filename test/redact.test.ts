import { describe, expect, it } from "vitest";
import { loadRedactedBundle, looksRandom, redactBundle, redactText, shannonEntropy } from "../src/redact/index.js";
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

describe("security review fixes (gaps A-D)", () => {
  const pw = f.token(16);
  const bundleWith = (items: EvidenceBundle["items"]): EvidenceBundle => ({
    schemaVersion: 1,
    target: { kind: "pod", namespace: "ns", name: "p" },
    collectedAt: "2026-12-09T15:00:00.000Z",
    durationMs: 0,
    redaction: { applied: false, counts: {} },
    items,
  });

  it("A: ConfigMap entries named like schema identifiers (type, kind, id, status, pod) are still redacted", () => {
    const out = redactBundle(
      bundleWith([
        {
          id: "ev:configmap:c",
          kind: "configmap",
          summary: "ConfigMap c",
          data: {
            name: "c",
            truncatedKeys: [],
            data: {
              type: `Bearer ${pw}`,
              kind: `postgres://u:${pw}@db`,
              id: `password=${pw}`,
              status: f.token(32),
              pod: "web-1",
            },
          },
        },
      ]),
    );
    const json = JSON.stringify(out);
    expect(json).not.toContain(pw);
    const cm = out.items[0];
    expect(cm?.kind === "configmap" && cm.data.data.pod).toBe("web-1");
  });

  it("A: node labels are cluster data too", () => {
    const out = redactBundle(
      bundleWith([
        {
          id: "ev:node:n",
          kind: "node",
          summary: "Node n",
          data: { name: "n", unschedulable: false, conditions: [], capacity: {}, allocatable: {}, taints: [], labels: { kind: `token=${pw}`, "kubernetes.io/hostname": "n" } },
        },
      ]),
    );
    expect(JSON.stringify(out)).not.toContain(pw);
    const n = out.items[0];
    expect(n?.kind === "node" && n.data.labels["kubernetes.io/hostname"]).toBe("n");
  });

  it("A: schema identifier fields on structured evidence are still left alone", () => {
    const out = redactBundle(bundleWith([{ id: "ev:notfound:pod:p", kind: "not-found", summary: "gone", data: { kind: "Pod", namespace: "ns", name: "p" } }]));
    expect(out.items[0]?.data).toEqual({ kind: "Pod", namespace: "ns", name: "p" });
  });

  it("quota counts under keys like count/secrets are not mistaken for secrets", () => {
    const out = redactBundle(bundleWith([{ id: "ev:quota:q", kind: "quota", summary: "q", data: { name: "q", hard: { secrets: "10", "count/secrets": "10" }, used: { secrets: "3" } } }]));
    const q = out.items[0];
    expect(q?.kind === "quota" && q.data).toMatchObject({ hard: { secrets: "10", "count/secrets": "10" }, used: { secrets: "3" } });
  });

  it.each([
    ["B: DB_PASS=", `DB_PASS=${pw}`],
    ["B: MYSQL_PASS:", `MYSQL_PASS: ${pw}`],
    ["B: SIGNING_KEY=", `SIGNING_KEY=${pw}`],
    ["B: tls.key:", `tls.key: ${pw}`],
    ["C: --password <space> value", `app --password ${pw} --port 8080`],
    ["C: -token <space> value", `run -token ${pw}`],
    ["D: URL with empty user", `redis://:${pw}@redis:6379/0`],
  ])("%s", (_name, input) => {
    const { text } = redactText(input);
    expect(text).not.toContain(pw);
  });

  it("C: keeps the rest of the command line", () => {
    expect(redactText(`app --password ${pw} --port 8080`).text).toBe("app --password [REDACTED:env-secret] --port 8080");
  });

  it("D: keeps scheme and host of a URL with an empty user", () => {
    expect(redactText(`redis://:${pw}@redis:6379/0`).text).toBe("redis://:[REDACTED:url-password]@redis:6379/0");
  });

  it("B: env vars and ConfigMap keys named *_PASS / *_KEY are redacted by name", () => {
    const out = redactBundle(
      bundleWith([
        {
          id: "ev:configmap:c",
          kind: "configmap",
          summary: "c",
          data: { name: "c", truncatedKeys: [], data: { REDIS_PASS: "hunter2", SIGNING_KEY: "abcd", PASSPORT_REGION: "eu", MONKEY: "banana" } },
        },
      ]),
    );
    const cm = out.items[0];
    expect(cm?.kind === "configmap" && cm.data.data).toEqual({
      REDIS_PASS: "[REDACTED:env-secret]",
      SIGNING_KEY: "[REDACTED:env-secret]",
      PASSPORT_REGION: "eu",
      MONKEY: "banana",
    });
  });

  it("C: a secret flag and its value as separate command elements", () => {
    const out = redactBundle(
      bundleWith([
        {
          id: "ev:container:p/app",
          kind: "container",
          summary: "c",
          data: {
            pod: "p",
            name: "app",
            init: false,
            image: "app:1",
            ready: false,
            restartCount: 0,
            state: { kind: "running" },
            requests: {},
            limits: {},
            ports: [],
            command: ["app", "--password", pw, "--token-file", "/run/secrets/token", "--port", "8080"],
            env: [],
            envFrom: [],
          },
        },
      ]),
    );
    const ctr = out.items[0];
    expect(ctr?.kind === "container" && ctr.data.command).toEqual(["app", "--password", "[REDACTED:env-secret]", "--token-file", "/run/secrets/token", "--port", "8080"]);
  });

  it.each(["tests passed=12 failed=0", "bypass=true", "key: password", "--token-file /run/secrets/token", "monkey=banana"])(
    "new rules leave %j alone",
    (input) => {
      expect(redactText(input).text).toBe(input);
    },
  );
});

describe("loadRedactedBundle", () => {
  it("validates and re-redacts a bundle from disk", () => {
    const secret = f.token(30);
    const raw = {
      schemaVersion: 1,
      target: { kind: "pod", namespace: "ns", name: "p" },
      collectedAt: "2026-12-09T15:00:00.000Z",
      durationMs: 0,
      redaction: { applied: true, counts: {} },
      items: [{ id: "ev:error:1", kind: "collection-error", summary: `failed with token=${secret}`, data: { step: "x", message: "m" } }],
    };
    const b = loadRedactedBundle(raw);
    expect(JSON.stringify(b)).not.toContain(secret);
  });

  it("rejects input that is not a bundle", () => {
    expect(() => loadRedactedBundle({ items: [] })).toThrow();
  });
});

describe("whole-repo security review: redaction gaps", () => {
  const pw = f.token(20);
  /** Low entropy, so only the key/flag/URL patterns can catch it. */
  const weak = "hunter2";
  const gh = f.githubToken();
  const bundleWith = (items: EvidenceBundle["items"]): EvidenceBundle => ({
    schemaVersion: 1,
    target: { kind: "pod", namespace: "ns", name: "p" },
    collectedAt: "2026-12-09T15:00:00.000Z",
    durationMs: 0,
    redaction: { applied: false, counts: {} },
    items,
  });
  const lower = (n: number) => f.str(n, "abcdefghijklmnopqrstuvwxyz0123456789");
  const lowerKey = () => {
    for (;;) {
      const s = f.str(32, "abcdefghijklmnopqrstuvwxyz0123456789");
      if (/[0-9]/.test(s) && /[a-z]/.test(s)) return s;
    }
  };

  it.each([
    ["pw as a key part", `DB_PW=${weak}`],
    ["pw as a JSON key", `{"pw":"${weak}"}`],
    ["mysql password attached to -p", `mysql -uroot -h db -p${weak} orders`],
    ["mysqldump password attached to -p", `mysqldump -p${weak} --all-databases`],
    ["URL password containing @", `postgres://app:p@${weak}@db:5432/orders`],
    ["GitLab token", `glpat-${lower(20)}`],
    ["Docker Hub token", `dckr_pat_${lower(27)}`],
    ["Hugging Face token", `hf_${lower(34)}`],
    ["npm token", `npm_${lower(36)}`],
    ["Slack config token", `xoxe-1-${lower(40)}`],
  ])("%s", (_name, input) => {
    const secret = input.includes(weak) ? weak : input.replace(/^.*?(?:-|_)(?=[A-Za-z0-9]{20,}$)/, "");
    const { text } = redactText(input);
    expect(text).not.toContain(secret);
  });

  it("stays linear on long adversarial lines", () => {
    for (const line of ["mysql ".repeat(20_000), `mysql ${"a ".repeat(50_000)}`, `postgres://u:${"@".repeat(100_000)}`, `glpat-${"a".repeat(100_000)}`]) {
      const t = performance.now();
      redactText(line);
      expect(performance.now() - t, line.slice(0, 20)).toBeLessThan(250);
    }
  });

  it("catches 32+ character single-case alphanumeric keys", () => {
    const key = lowerKey();
    expect(redactText(`api_endpoint_key ${key}`).text).not.toContain(key);
    expect(looksRandom(key)).toBe(true);
    expect(looksRandom(key.toUpperCase())).toBe(true);
  });

  it("still leaves pw-like words, ports and long Kubernetes names alone", () => {
    expect(redactText("pwm driver loaded; passed checks").text).toBe("pwm driver loaded; passed checks");
    expect(redactText("docker run -p8080:80 nginx").text).toBe("docker run -p8080:80 nginx");
    expect(looksRandom("kt09unschedulablenodeselectorgpuinference")).toBe(false);
    expect(redactText("postgres://app@db:5432/orders").text).toBe("postgres://app@db:5432/orders");
  });

  it("redacts cluster text in identifier fields when it is not identifier-shaped", () => {
    const out = redactBundle(
      bundleWith([
        {
          id: "ev:event:9",
          kind: "event",
          summary: "e",
          data: {
            type: `DB_PASSWORD=${pw}`,
            reason: "Custom",
            message: "m",
            count: 1,
            involvedObject: { kind: gh, name: "p" },
            source: "x",
            lastTimestamp: "2026-12-09T15:59:46.000Z",
          },
        },
      ]),
    );
    const e = out.items[0];
    expect(JSON.stringify(out)).not.toContain(pw);
    expect(JSON.stringify(out)).not.toContain(gh);
    expect(e?.kind === "event" && e.data.source).toBe("x");
    expect(e?.kind === "event" && e.data.lastTimestamp).toBe("2026-12-09T15:59:46.000Z");
  });
});
