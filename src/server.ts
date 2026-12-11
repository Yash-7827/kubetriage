/**
 * HTTP API (SOW §5): POST /triage runs a triage and returns the report; POST /webhook/alertmanager
 * accepts an Alertmanager webhook (FR-1), answers 202 at once and triages each firing alert's
 * pod or deployment in the background. Reports are kept in memory (last 100) for
 * GET /reports/:traceId. Read-only like the rest of kubetriage: nothing here writes to the cluster.
 *
 * Fails closed: the server refuses to start without KUBETRIAGE_API_TOKEN (required as
 * `Authorization: Bearer <token>` on every route except /healthz) unless
 * KUBETRIAGE_ALLOW_UNAUTHENTICATED=true. Reports contain (redacted) logs and events, and LLM
 * escalations cost money, so access is also bounded by an optional namespace allow-list
 * (KUBETRIAGE_NAMESPACES) and an hourly triage cap (KUBETRIAGE_MAX_TRIAGES_PER_HOUR).
 */
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance, type FastifyReply } from "fastify";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { Logger } from "pino";
import { z } from "zod";
import { createClusterReader } from "./collector/kube.js";
import { loadKubeConfig } from "./collector/kubeconfig.js";
import { loadConfig, type Config } from "./config.js";
import { KubeConfigError } from "./errors.js";
import { createProvider } from "./llm/index.js";
import { loggerOptions } from "./logger.js";
import { render, targetLabel, type ReportFormat } from "./report/index.js";
import { parseTarget, TriageTargetSchema, type TriageTarget } from "./target.js";
import { triage } from "./triage.js";
import type { Report } from "./types.js";

export interface TriageRunOptions {
  traceId: string;
  logger: Logger;
  simulateLlmOutage: boolean;
}
export type TriageFn = (target: TriageTarget, opts: TriageRunOptions) => Promise<Report>;

export interface ServerOptions {
  /** false disables logging (tests); a stream captures log lines. Default: stdout. */
  logger?: false | { stream: Writable };
  /** Runs one triage. Default: the real pipeline against the cluster from KUBE_CONTEXT or in-cluster. */
  triage?: TriageFn;
  /**
   * Bearer token required on all routes but /healthz; pass `undefined` explicitly for no auth.
   * Omitted: apiTokenFromEnv(process.env), which throws when no token is set (fail closed).
   */
  apiToken?: string | undefined;
  /** Triages running at once (sync and webhook together). Default 4. */
  maxInFlight?: number;
  /** Namespaces that may be triaged; undefined allows all. Default: $KUBETRIAGE_NAMESPACES. */
  namespaces?: readonly string[] | undefined;
  /** Triages started per rolling hour, which bounds LLM spend. Default: $KUBETRIAGE_MAX_TRIAGES_PER_HOUR or 60. */
  maxTriagesPerHour?: number;
  /** Clock in ms (tests). */
  now?: () => number;
}

export const DEFAULT_MAX_TRIAGES_PER_HOUR = 60;
const HOUR_MS = 3_600_000;

/** Comma-separated namespace list, or undefined when unset or empty (all namespaces). */
export function parseNamespaces(raw: string | undefined): string[] | undefined {
  const list = (raw ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

export class ServerConfigError extends Error {
  override name = "ServerConfigError";
}

/**
 * The bearer token the server requires. Fails closed: with no token it refuses to start unless
 * KUBETRIAGE_ALLOW_UNAUTHENTICATED=true says that open access is intended (local demos).
 */
export function apiTokenFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const token = env.KUBETRIAGE_API_TOKEN?.trim();
  if (token) return token;
  if (env.KUBETRIAGE_ALLOW_UNAUTHENTICATED === "true") return undefined;
  throw new ServerConfigError(
    "KUBETRIAGE_API_TOKEN is not set. Set it to require a bearer token, or set KUBETRIAGE_ALLOW_UNAUTHENTICATED=true to run without authentication (local use only).",
  );
}

function maxPerHourFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.KUBETRIAGE_MAX_TRIAGES_PER_HOUR;
  if (raw === undefined || raw === "") return DEFAULT_MAX_TRIAGES_PER_HOUR;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new ServerConfigError(`KUBETRIAGE_MAX_TRIAGES_PER_HOUR must be a positive integer, got "${raw}"`);
  return n;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Resolves when no background triage is running (tests, graceful shutdown). */
    triageIdle(): Promise<void>;
  }
}

/** Reports kept for GET /reports/:traceId. */
const MAX_STORED_REPORTS = 100;
/** Alerts triaged per webhook call; the rest are listed as skipped. */
export const MAX_TARGETS_PER_WEBHOOK = 10;

const FormatSchema = z.enum(["json", "markdown"]);

const TriageBody = z.strictObject({
  /** `<ns>/<pod>` or `<ns>/deployment/<name>`. */
  target: z.string().min(1).max(600),
  format: FormatSchema.optional(),
  simulateLlmOutage: z.boolean().optional(),
});

/** The parts of the Alertmanager webhook payload (version 4) that kubetriage uses. */
const AlertmanagerPayload = z.object({
  alerts: z
    .array(
      z.object({
        status: z.string(),
        labels: z.record(z.string(), z.string()),
        fingerprint: z.string().optional(),
      }),
    )
    .max(1000),
});

type Alert = z.infer<typeof AlertmanagerPayload>["alerts"][number];

/** The pod (preferred) or deployment an alert is about, from its `namespace`/`pod`/`deployment` labels. */
export function alertTarget(alert: Alert): TriageTarget | null {
  const { namespace, pod, deployment } = alert.labels;
  if (!namespace) return null;
  const candidate = pod ? { kind: "pod", namespace, name: pod } : deployment ? { kind: "deployment", namespace, name: deployment } : null;
  const parsed = candidate && TriageTargetSchema.safeParse(candidate);
  return parsed?.success ? parsed.data : null;
}

function realTriage(): TriageFn {
  let cached: { cfg: Config; deps: ReturnType<typeof createClusterReader> } | undefined;
  return async (target, opts) => {
    cached ??= { cfg: loadConfig(), deps: createClusterReader(loadKubeConfig().kc) };
    const { cfg, deps } = cached;
    return triage(
      target,
      { ...deps, agent: cfg.agent, provider: () => createProvider(cfg.llm) },
      {
        traceId: opts.traceId,
        logger: opts.logger,
        threshold: cfg.triage.threshold,
        collectTimeoutMs: cfg.triage.collectTimeoutMs,
        simulateLlmOutage: opts.simulateLlmOutage || cfg.triage.simulateLlmOutage,
      },
    );
  };
}

/**
 * Fastify's logger is pino (or, with logging off, a no-op logger with the same methods), so it
 * can be passed where the pipeline expects a pino Logger. Only info/warn/error/child are used.
 */
const asPino = (l: FastifyBaseLogger): Logger => l as unknown as Logger;

function tokenMatches(header: string | undefined, token: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${token}`));
}

function send(reply: FastifyReply, report: Report, format: ReportFormat) {
  if (format === "markdown") return reply.type("text/markdown; charset=utf-8").send(render(report, "markdown"));
  return reply.type("application/json; charset=utf-8").send(render(report, "json"));
}

function badRequest(reply: FastifyReply, err: z.ZodError) {
  return reply.code(400).send({ error: "bad_request", message: z.prettifyError(err) });
}

export function buildServer(opts: ServerOptions = {}): FastifyInstance {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : opts.logger
          ? { ...loggerOptions, stream: opts.logger.stream }
          : loggerOptions,
    genReqId: () => randomUUID(),
    // Request id is logged as `traceId` (CLAUDE.md logging convention).
    logController: new LogController({ requestIdLogLabel: "traceId" }),
  });

  const run = opts.triage ?? realTriage();
  const apiToken = "apiToken" in opts ? opts.apiToken : apiTokenFromEnv(process.env);
  const maxInFlight = opts.maxInFlight ?? 4;
  const namespaces = "namespaces" in opts ? opts.namespaces : parseNamespaces(process.env.KUBETRIAGE_NAMESPACES);
  const maxPerHour = opts.maxTriagesPerHour ?? maxPerHourFromEnv(process.env);
  const now = opts.now ?? Date.now;
  /** Start times of triages in the last hour. */
  const recent: number[] = [];
  const reports = new Map<string, Report>();
  /** Running triages by target, so one target is never triaged twice at once. */
  const inFlight = new Map<string, Promise<unknown>>();

  const store = (r: Report) => {
    reports.set(r.traceId, r);
    while (reports.size > MAX_STORED_REPORTS) reports.delete(reports.keys().next().value!);
  };

  type Refusal = "busy" | "duplicate" | "forbidden" | "rate_limited";
  const REFUSAL_TEXT = (r: Refusal, label: string, ns: string): string =>
    ({
      busy: `${maxInFlight} triages already running`,
      duplicate: `${label} is already being triaged`,
      forbidden: `namespace ${ns} is not in KUBETRIAGE_NAMESPACES`,
      rate_limited: `${maxPerHour} triages already started in the last hour (KUBETRIAGE_MAX_TRIAGES_PER_HOUR)`,
    })[r];

  /** Starts a triage unless the namespace is not allowed, the target is running, or a cap is hit. */
  const start = (target: TriageTarget, traceId: string, logger: Logger, simulateLlmOutage: boolean): Promise<Report> | Refusal => {
    const key = targetLabel(target);
    if (namespaces && !namespaces.includes(target.namespace)) return "forbidden";
    if (inFlight.has(key)) return "duplicate";
    if (inFlight.size >= maxInFlight) return "busy";
    const t = now();
    while (recent.length > 0 && recent[0]! <= t - HOUR_MS) recent.shift();
    if (recent.length >= maxPerHour) return "rate_limited";
    recent.push(t);
    const p = run(target, { traceId, logger, simulateLlmOutage }).then((r) => {
      store(r);
      return r;
    });
    const tracked = p.finally(() => inFlight.delete(key));
    tracked.catch(() => undefined);
    inFlight.set(key, tracked);
    return p;
  };

  app.decorate("triageIdle", async () => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
  });

  app.addHook("onRequest", async (req, reply) => {
    if (!apiToken || req.url === "/healthz") return;
    if (!tokenMatches(req.headers.authorization, apiToken)) return reply.code(401).send({ error: "unauthorized" });
  });

  app.get("/healthz", () => ({ status: "ok" }));

  app.post("/triage", async (req, reply) => {
    const body = TriageBody.safeParse(req.body ?? {});
    if (!body.success) return badRequest(reply, body.error);
    let target: TriageTarget;
    try {
      target = parseTarget(body.data.target);
    } catch (err) {
      return reply.code(400).send({ error: "bad_request", message: err instanceof Error ? err.message : String(err) });
    }
    const started = start(target, req.id, asPino(req.log), body.data.simulateLlmOutage ?? false);
    if (typeof started === "string") {
      const message = REFUSAL_TEXT(started, targetLabel(target), target.namespace);
      if (started === "forbidden") return reply.code(403).send({ error: "forbidden_namespace", message });
      if (started === "duplicate") return reply.code(409).send({ error: "in_progress", message });
      return reply
        .code(429)
        .header("retry-after", String(started === "busy" ? 10 : Math.max(1, Math.ceil(((recent[0] ?? now()) + HOUR_MS - now()) / 1000))))
        .send({ error: started, message });
    }
    try {
      return send(reply, await started, body.data.format ?? "json");
    } catch (err) {
      if (err instanceof KubeConfigError) return reply.code(503).send({ error: "cluster_unavailable", message: err.message });
      req.log.error({ err }, "triage failed");
      return reply.code(500).send({ error: "triage_failed", traceId: req.id });
    }
  });

  app.post("/webhook/alertmanager", async (req, reply) => {
    const payload = AlertmanagerPayload.safeParse(req.body);
    if (!payload.success) return badRequest(reply, payload.error);

    const accepted: Array<{ target: string; traceId: string }> = [];
    const skipped: Array<{ alert: string; reason: string }> = [];
    const seen = new Set<string>();
    for (const alert of payload.data.alerts) {
      const name = alert.labels.alertname ?? alert.fingerprint ?? "alert";
      if (alert.status !== "firing") {
        skipped.push({ alert: name, reason: `status ${alert.status}` });
        continue;
      }
      const target = alertTarget(alert);
      if (!target) {
        skipped.push({ alert: name, reason: "no namespace with pod or deployment label" });
        continue;
      }
      const label = targetLabel(target);
      if (seen.has(label)) continue;
      seen.add(label);
      if (accepted.length >= MAX_TARGETS_PER_WEBHOOK) {
        skipped.push({ alert: name, reason: `more than ${MAX_TARGETS_PER_WEBHOOK} targets in one webhook` });
        continue;
      }
      const traceId = randomUUID();
      const logger = asPino(app.log.child({ traceId, alert: name, webhookTraceId: req.id }));
      const started = start(target, traceId, logger, false);
      if (typeof started === "string") {
        skipped.push({ alert: name, reason: started === "busy" ? "server busy" : REFUSAL_TEXT(started, label, target.namespace) });
        continue;
      }
      started.catch((err: unknown) => logger.error({ err, target }, "webhook triage failed"));
      accepted.push({ target: label, traceId });
    }
    req.log.info({ accepted: accepted.length, skipped: skipped.length }, "alertmanager webhook");
    return reply.code(202).send({ accepted, skipped });
  });

  app.get<{ Params: { traceId: string }; Querystring: { format?: string } }>("/reports/:traceId", async (req, reply) => {
    const format = FormatSchema.safeParse(req.query.format ?? "json");
    if (!format.success) return badRequest(reply, format.error);
    const report = reports.get(req.params.traceId);
    if (!report) return reply.code(404).send({ error: "not_found" });
    return send(reply, report, format.data);
  });

  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.PORT ?? 8080);
  let apiToken: string | undefined;
  let app: FastifyInstance;
  try {
    apiToken = apiTokenFromEnv(process.env);
    app = buildServer({ apiToken });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  if (!apiToken) app.log.warn("KUBETRIAGE_ALLOW_UNAUTHENTICATED=true: the API has no authentication");
  app.listen({ port, host: "0.0.0.0" }).catch((err: unknown) => {
    app.log.error({ err }, "failed to start server");
    process.exit(1);
  });
  // Kubernetes sends SIGTERM on rollout or eviction: stop accepting requests, let running
  // triages finish (bounded by the collect and agent deadlines), then exit.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      app.log.info({ signal }, "shutting down");
      void app
        .close()
        .then(() => app.triageIdle())
        .finally(() => process.exit(0));
    });
  }
}
