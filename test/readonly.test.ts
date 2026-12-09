/**
 * Static guardrail for CLAUDE.md constraints 1 and 2: no source file calls a client-node method
 * that writes, execs into pods, or reads Secrets. Cheap, and it fails the build the moment one
 * is added, before any reviewer has to notice.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const FORBIDDEN: Array<[string, RegExp]> = [
  ["write API call", /\.(create|replace|patch|delete|deleteCollection)Namespaced\w*\(/],
  ["cluster-scoped write", /\.(create|replace|patch|delete)(Node|Namespace|PersistentVolume|ClusterRole\w*)\w*\(/],
  ["pod exec/attach/port-forward", /\b(Exec|Attach|PortForward|Cp)\b\s*\(|new\s+(Exec|Attach|PortForward|Cp)\b|connect(Get|Post)Namespaced/],
  ["Secret read", /(read|list)\w*Secret\w*\(|SecretForAllNamespaces/],
  ["generic object API (can write anything)", /KubernetesObjectApi/],
];

describe("src/ is read-only", () => {
  const sources = files(SRC).map((f) => ({ f, text: readFileSync(f, "utf8") }));

  it("finds the source files", () => {
    expect(sources.length).toBeGreaterThan(5);
  });

  it.each(FORBIDDEN)("contains no %s", (_what, re) => {
    const hits = sources.filter((s) => re.test(s.text)).map((s) => s.f);
    expect(hits).toEqual([]);
  });
});
