/**
 * Checks the scenario bundles captured with `make fixtures` (test/fixtures/scenarios/<id>.json).
 * They come from a real cluster, so this only runs for the files that exist.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listScenarios } from "../eval/scenarios.js";
import { redactBundle } from "../src/redact/index.js";
import { EvidenceBundleSchema } from "../src/types.js";

const DIR = fileURLToPath(new URL("./fixtures/scenarios/", import.meta.url));
const scenarios = listScenarios().map((s) => ({ ...s, file: join(DIR, `${s.id}.json`) }));
const present = scenarios.filter((s) => existsSync(s.file));

describe("scenario fixtures", () => {
  for (const s of scenarios.filter((x) => !existsSync(x.file))) {
    it.todo(`${s.id}: not captured yet (run \`make scenarios\`, wait ~3 min, then \`make fixtures\` on Docker Desktop)`);
  }

  describe.each(present)("$id", (s) => {
    const json: unknown = JSON.parse(readFileSync(s.file, "utf8"));
    const bundle = EvidenceBundleSchema.parse(json);

    it("is a redacted bundle for the scenario's target", () => {
      expect(bundle.redaction.applied).toBe(true);
      expect(bundle.target).toEqual({ kind: "deployment", namespace: s.namespace, name: s.expected.target.split("/")[1] });
    });

    it("found the workload and at least one pod", () => {
      expect(bundle.items.some((i) => i.kind === "not-found")).toBe(false);
      expect(bundle.items.some((i) => i.kind === "pod")).toBe(true);
    });

    it("has nothing left to redact", () => {
      const again = redactBundle(bundle);
      expect(again.items).toEqual(bundle.items);
    });
  });
});
