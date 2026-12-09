import { randomUUID } from "node:crypto";
import { pino, type Logger, type LoggerOptions } from "pino";

/** Shared pino options so the CLI logger and Fastify's logger emit the same JSON shape. */
export const loggerOptions: LoggerOptions = {
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: "kubetriage" },
};

/** Root JSON logger. Every request/run should log through a child with a traceId. */
export const logger: Logger = pino(loggerOptions);

export function newTraceId(): string {
  return randomUUID();
}

export function childLogger(traceId: string = newTraceId()): Logger {
  return logger.child({ traceId });
}
