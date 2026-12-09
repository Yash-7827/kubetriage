import { Writable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";

const app = buildServer({ logger: false });
afterAll(() => app.close());

describe("server", () => {
  it("GET /healthz returns ok", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it.each(["/triage", "/webhook/alertmanager"])("POST %s is 501 until implemented", async (url) => {
    const res = await app.inject({ method: "POST", url, payload: {} });
    expect(res.statusCode).toBe(501);
  });

  it("logs every request with a traceId", async () => {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
        cb();
      },
    });
    const logged = buildServer({ logger: { stream } });
    await logged.inject({ method: "GET", url: "/healthz" });
    await logged.close();

    const requestLines = lines.filter((l) => l.msg === "incoming request" || l.msg === "request completed");
    expect(requestLines).toHaveLength(2);
    for (const line of requestLines) {
      expect(line.traceId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
      expect(line).not.toHaveProperty("reqId");
    }
  });
});
