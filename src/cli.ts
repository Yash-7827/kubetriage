#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { collect, type CollectDeps } from "./collector/index.js";
import { createClusterReader } from "./collector/kube.js";
import { loadKubeConfig } from "./collector/kubeconfig.js";
import { KubeConfigError } from "./errors.js";
import { z } from "zod";
import { loadConfig, type Config, type LlmConfig } from "./config.js";
import { createProvider, type Provider } from "./llm/index.js";
import { childLogger, newTraceId } from "./logger.js";
import { render } from "./report/index.js";
import { triage } from "./triage.js";
import { redactBundle } from "./redact/index.js";
import { parseTarget, type TriageTarget } from "./target.js";
import type { RedactedEvidenceBundle } from "./types.js";

const USAGE = `usage:
  kubetriage <ns>/<pod> | <ns>/deployment/<name> [--format markdown|json] [--json] [--context <name>]
             [--timeout <ms>] [--threshold <0-1>] [--no-llm] [--simulate-llm-outage]
  kubetriage collect <ns>/<pod> | <ns>/deployment/<name> [--json] [--context <name>] [--timeout <ms>]

  --context              kube context to use (default: $KUBE_CONTEXT; the kubeconfig's current context
                         is never used). With neither, inside a pod the pod's ServiceAccount is used.
  --format               report format (default markdown); --json is short for --format json.
                         With collect, --json prints the redacted evidence bundle.
  --timeout              collection deadline in milliseconds (default 15000)
  --threshold            rule confidence needed to skip the LLM (default 0.8)
  --no-llm               never call the LLM; ambiguous cases get the rules-only report
  --simulate-llm-outage  the LLM is "down": escalations fall back to the rules-only report

  The LLM provider and budget are set by KUBETRIAGE_* environment variables (see README).`;

export interface CliIO {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Injected in tests; defaults to the real cluster via kubeconfig. */
  deps?: (context: string | undefined) => CollectDeps;
  /** Injected in tests; defaults to the provider chosen by config. */
  provider?: (cfg: LlmConfig) => Provider;
  /** Environment for config; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

const defaultIO: CliIO = {
  out: (s) => process.stdout.write(s + "\n"),
  err: (s) => process.stderr.write(s + "\n"),
};

function realDeps(context: string | undefined): CollectDeps {
  const { kc } = loadKubeConfig({ context });
  return createClusterReader(kc);
}

export async function main(argv: string[], io: CliIO = defaultIO): Promise<number> {
  if (argv[0] === "collect") return collectCommand(argv.slice(1), io);

  const arg = argv[0];
  if (arg === undefined || arg === "-h" || arg === "--help") {
    io.err(USAGE);
    return arg === undefined ? 2 : 0;
  }
  return triageCommand(argv, io);
}

async function triageCommand(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string" },
        json: { type: "boolean", default: false },
        context: { type: "string" },
        timeout: { type: "string" },
        threshold: { type: "string" },
        "no-llm": { type: "boolean", default: false },
        "simulate-llm-outage": { type: "boolean", default: false },
      },
    });
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    io.err(USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) {
    io.err(USAGE);
    return 2;
  }
  let target: TriageTarget;
  try {
    target = parseTarget(positionals[0] ?? "");
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    io.err(USAGE);
    return 2;
  }
  const format = values.json ? "json" : (values.format ?? "markdown");
  if (format !== "markdown" && format !== "json") {
    io.err(`--format must be markdown or json, got "${format}"`);
    return 2;
  }
  const timeoutMs = values.timeout === undefined ? undefined : Number(values.timeout);
  if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0)) {
    io.err(`--timeout must be a positive integer number of milliseconds, got "${values.timeout}"`);
    return 2;
  }
  const threshold = values.threshold === undefined ? undefined : Number(values.threshold);
  if (threshold !== undefined && !(values.threshold?.trim() && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1)) {
    io.err(`--threshold must be a number between 0 and 1, got "${values.threshold}"`);
    return 2;
  }

  let cfg: Config;
  try {
    cfg = loadConfig(io.env ?? process.env);
  } catch (err) {
    io.err(`kubetriage: invalid configuration: ${err instanceof z.ZodError ? z.prettifyError(err) : String(err)}`);
    return 2;
  }

  let deps: CollectDeps;
  try {
    deps = (io.deps ?? realDeps)(values.context);
  } catch (err) {
    if (err instanceof KubeConfigError) {
      io.err(`kubetriage: ${err.message}`);
      return 2;
    }
    throw err;
  }

  const traceId = newTraceId();
  const report = await triage(
    target,
    { ...deps, agent: cfg.agent, provider: () => (io.provider ?? createProvider)(cfg.llm) },
    {
      traceId,
      logger: childLogger(traceId),
      threshold: threshold ?? cfg.triage.threshold,
      collectTimeoutMs: timeoutMs ?? cfg.triage.collectTimeoutMs,
      simulateLlmOutage: values["simulate-llm-outage"] || cfg.triage.simulateLlmOutage,
      llm: values["no-llm"] ? "off" : "auto",
    },
  );
  io.out(render(report, format).trimEnd());
  return 0;
}

async function collectCommand(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        context: { type: "string" },
        timeout: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    io.err(USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.err(USAGE);
    return 0;
  }
  if (positionals.length !== 1) {
    io.err(USAGE);
    return 2;
  }
  let target: TriageTarget;
  try {
    target = parseTarget(positionals[0] ?? "");
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const timeoutMs = values.timeout === undefined ? undefined : Number(values.timeout);
  if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0)) {
    io.err(`--timeout must be a positive integer number of milliseconds, got "${values.timeout}"`);
    return 2;
  }

  const log = childLogger();
  let deps: CollectDeps;
  try {
    deps = (io.deps ?? realDeps)(values.context);
  } catch (err) {
    if (err instanceof KubeConfigError) {
      io.err(`kubetriage: ${err.message}`);
      return 2;
    }
    throw err;
  }

  const raw = await collect(target, deps, timeoutMs === undefined ? {} : { timeoutMs });
  // Nothing leaves the process un-redacted (CLAUDE.md constraint 3).
  const bundle = redactBundle(raw);
  log.info(
    { target, items: bundle.items.length, redactions: bundle.redaction.counts, durationMs: bundle.durationMs },
    "evidence collected",
  );
  io.out(values.json ? JSON.stringify(bundle, null, 2) : renderSummary(bundle));
  return 0;
}

function renderSummary(bundle: RedactedEvidenceBundle): string {
  const t = bundle.target;
  const head = `Evidence for ${t.namespace}/${t.kind === "deployment" ? `deployment/${t.name}` : t.name} (${bundle.items.length} items, ${bundle.durationMs} ms)`;
  return [head, ...bundle.items.map((i) => `  ${i.id.padEnd(48)} ${i.summary}`)].join("\n");
}

function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    // realpath: the npm bin entry is a symlink to dist/cli.js.
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false;
  }
}

// Run only when executed directly, not when imported by tests.
if (invokedDirectly()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`kubetriage: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
