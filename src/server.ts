import Fastify, { LogController, type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { loggerOptions } from "./logger.js";

const notImplemented = { error: "not_implemented", message: "triage is not implemented yet" } as const;

export interface ServerOptions {
  /** false disables logging (tests); a stream captures log lines. Default: stdout. */
  logger?: false | { stream: Writable };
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

  app.get("/healthz", () => ({ status: "ok" }));
  app.post("/triage", async (_req, reply) => reply.code(501).send(notImplemented));
  app.post("/webhook/alertmanager", async (_req, reply) => reply.code(501).send(notImplemented));

  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.PORT ?? 8080);
  const app = buildServer();
  app.listen({ port, host: "0.0.0.0" }).catch((err: unknown) => {
    app.log.error({ err }, "failed to start server");
    process.exit(1);
  });
}
