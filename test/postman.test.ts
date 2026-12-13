/**
 * postman/ must stay in step with the eval scenarios (one request per scenario, asserting its
 * expected root cause and path), every request must carry tests, and the committed environment
 * must hold no token. CI runs the collection with Newman against the in-cluster server.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface Item {
  name: string;
  item?: Item[];
  event?: Array<{ listen: string; script: { exec: string[] } }>;
  request?: { method: string; url: { raw: string }; body?: { raw: string }; auth?: { type: string } };
}

const read = <T>(path: string): T => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8")) as T;
const collection = read<Item & { auth: { type: string; bearer: Array<{ value: string }> } }>("postman/kubetriage.postman_collection.json");
const environment = read<{ values: Array<{ key: string; value: string; type: string }> }>("postman/kubetriage.local.postman_environment.json");

const folder = (name: string): Item[] => collection.item?.find((f) => f.name === name)?.item ?? [];
const requests = (items: Item[] = collection.item ?? []): Item[] => items.flatMap((i) => (i.item ? requests(i.item) : [i]));
const testScript = (i: Item): string => i.event?.find((e) => e.listen === "test")?.script.exec.join("\n") ?? "";
const body = (i: Item): Record<string, unknown> => (i.request?.body ? (JSON.parse(i.request.body.raw) as Record<string, unknown>) : {});

const scenarios = readdirSync(new URL("../eval/scenarios/", import.meta.url))
  .filter((d) => /^\d\d-/.test(d))
  .sort()
  .map((dir) => {
    const e = read<{ target: string; rootCause: string; expectedPath: string }>(`eval/scenarios/${dir}/expected.json`);
    return { dir, target: `kt-${dir}/${e.target}`, rootCause: e.rootCause, path: e.expectedPath };
  });

describe("postman collection", () => {
  it("has one request per eval scenario, in the folder for its path, asserting its root cause and path", () => {
    for (const s of scenarios) {
      const items = folder(s.path === "rules" ? "Rules path" : "LLM path").filter((i) => body(i).target === s.target);
      expect(items, s.dir).toHaveLength(1);
      const script = testScript(items[0]!);
      expect(script, s.dir).toContain(`.to.eql("${s.rootCause}")`);
      expect(script, s.dir).toContain(`pm.expect(r.path).to.eql("${s.path}")`);
    }
    expect(requests(folder("Rules path")).length + requests(folder("LLM path")).length).toBe(scenarios.length);
  });

  it("gives every request tests and uses only the API's routes and methods", () => {
    const routes = /^\{\{baseUrl\}\}\/(?:healthz|triage|webhook\/alertmanager|reports\/[^/?]+)(?:\?.*)?$/;
    for (const r of requests()) {
      expect(testScript(r), r.name).toMatch(/pm\.test\(/);
      expect(r.request?.url.raw, r.name).toMatch(routes);
      expect(["GET", "POST"], r.name).toContain(r.request?.method);
    }
  });

  it("authenticates with the token variable, never a literal token", () => {
    expect(collection.auth).toEqual({ type: "bearer", bearer: [{ key: "token", value: "{{apiToken}}", type: "string" }] });
    expect(environment.values.find((v) => v.key === "apiToken")).toEqual({ key: "apiToken", value: "", type: "secret", enabled: true });
  });

  it("checks the LLM-outage fallback for both ambiguous scenarios", () => {
    const outage = folder("Failure modes");
    expect(outage.map((i) => body(i))).toEqual(scenarios.filter((s) => s.path === "llm").map((s) => ({ target: s.target, simulateLlmOutage: true })).reverse());
    for (const i of outage) expect(testScript(i)).toContain('["llm_unavailable", "ambiguous"]');
  });
});
