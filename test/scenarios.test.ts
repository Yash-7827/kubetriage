import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { EVAL_LABEL_KEY, EVAL_LABEL_VALUE, listScenarios } from "../eval/scenarios.js";

interface K8sDoc {
  apiVersion?: string;
  kind?: string;
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string> };
  spec?: {
    template?: {
      metadata?: { labels?: Record<string, string> };
      spec?: { containers?: { image?: string }[] };
    };
  };
}

function loadDocs(file: string): K8sDoc[] {
  return parseAllDocuments(readFileSync(file, "utf8")).map((d) => {
    expect(d.errors, `${file}: YAML errors`).toEqual([]);
    return d.toJS() as K8sDoc;
  });
}

const scenarios = listScenarios();

describe("eval scenarios", () => {
  it("has the 12 scenarios from SOW §9 with unique two-digit prefixes", () => {
    expect(scenarios).toHaveLength(12);
    const prefixes = scenarios.map((s) => s.id.slice(0, 3));
    expect(prefixes).toEqual(Array.from({ length: 12 }, (_, i) => `${String(i + 1).padStart(2, "0")}-`));
  });

  it("expects the LLM path only for scenarios 11 and 12", () => {
    const llm = scenarios.filter((s) => s.expected.expectedPath === "llm").map((s) => s.id.slice(0, 2));
    expect(llm).toEqual(["11", "12"]);
  });

  describe.each(scenarios)("$id", (s) => {
    const manifest = join(s.dir, "manifest.yaml");
    const v2 = join(s.dir, "manifest-v2.yaml");

    it("has manifest.yaml and a valid expected.json", () => {
      expect(existsSync(manifest)).toBe(true);
      // expected.json is validated by listScenarios() via ExpectedSchema.
    });

    it("creates its own labelled namespace kt-<dir> first", () => {
      const [first] = loadDocs(manifest);
      expect(first?.kind).toBe("Namespace");
      expect(first?.metadata?.name).toBe(s.namespace);
      expect(first?.metadata?.labels?.[EVAL_LABEL_KEY]).toBe(EVAL_LABEL_VALUE);
    });

    it("keeps every object in its namespace, labelled, with pinned images", () => {
      const docs = [...loadDocs(manifest), ...(existsSync(v2) ? loadDocs(v2) : [])];
      const objects = docs.filter((d) => d.kind !== "Namespace");
      expect(objects.length).toBeGreaterThan(0);
      for (const obj of objects) {
        const where = `${obj.kind}/${obj.metadata?.name}`;
        expect(obj.metadata?.namespace, where).toBe(s.namespace);
        expect(obj.metadata?.labels?.[EVAL_LABEL_KEY], where).toBe(EVAL_LABEL_VALUE);
        const template = obj.spec?.template;
        if (template) {
          expect(template.metadata?.labels?.[EVAL_LABEL_KEY], `${where} pod template`).toBe(EVAL_LABEL_VALUE);
          expect(template.metadata?.labels?.["kubetriage.io/scenario"], `${where} pod template`).toBe(
            s.id.slice(0, 2),
          );
          for (const c of template.spec?.containers ?? []) {
            expect(c.image, `${where} image`).toMatch(/:[\w.-]+$/);
            expect(c.image, `${where} image`).not.toMatch(/:latest$/);
          }
        }
      }
    });

    it("targets a Deployment defined in its manifest", () => {
      const name = s.expected.target.split("/")[1];
      const docs = [...loadDocs(manifest), ...(existsSync(v2) ? loadDocs(v2) : [])];
      expect(docs.some((d) => d.kind === "Deployment" && d.metadata?.name === name)).toBe(true);
    });

    it("never ships a Secret (constraint 2: scenarios reference missing Secrets only)", () => {
      const docs = [...loadDocs(manifest), ...(existsSync(v2) ? loadDocs(v2) : [])];
      expect(docs.filter((d) => d.kind === "Secret")).toEqual([]);
    });
  });
});
