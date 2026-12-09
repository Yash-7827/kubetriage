// `make fixtures`: collects a redacted evidence bundle from every deployed eval scenario and writes
// it to test/fixtures/scenarios/<id>.json. Run after `make scenarios` once the workloads have had
// a few minutes to reach their failure state. Uses $KUBE_CONTEXT only (the Makefile pins it).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { collect } from "../src/collector/index.js";
import { createClusterReader } from "../src/collector/kube.js";
import { loadKubeConfig } from "../src/collector/kubeconfig.js";
import { redactBundle } from "../src/redact/index.js";
import { parseTarget } from "../src/target.js";
import { listScenarios } from "./scenarios.js";

const ALLOWED_CONTEXTS = ["docker-desktop", "kind-kubetriage"];
const OUT_DIR = fileURLToPath(new URL("../test/fixtures/scenarios/", import.meta.url));

const context = process.env.KUBE_CONTEXT;
if (!context || !ALLOWED_CONTEXTS.includes(context)) {
  console.error(`refusing: KUBE_CONTEXT must be one of ${ALLOWED_CONTEXTS.join(", ")} (got "${context ?? ""}")`);
  process.exit(1);
}

const only = process.argv.slice(2);
const deps = createClusterReader(loadKubeConfig({ context }).kc);
mkdirSync(OUT_DIR, { recursive: true });

let failed = 0;
for (const s of listScenarios()) {
  if (only.length > 0 && !only.some((o) => s.id.startsWith(o))) continue;
  const target = parseTarget(`${s.namespace}/${s.expected.target}`);
  const bundle = redactBundle(await collect(target, deps));
  const notFound = bundle.items.some((i) => i.kind === "not-found");
  const pods = bundle.items.filter((i) => i.kind === "pod").length;
  const file = join(OUT_DIR, `${s.id}.json`);
  writeFileSync(file, JSON.stringify(bundle, null, 2) + "\n");
  const status = notFound ? "NOT FOUND (is the scenario deployed?)" : `${bundle.items.length} items, ${pods} pod(s)`;
  console.log(`${s.id.padEnd(34)} ${status}  -> ${file}`);
  if (notFound) failed++;
}
process.exitCode = failed > 0 ? 1 : 0;
