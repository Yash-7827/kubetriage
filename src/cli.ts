#!/usr/bin/env node
import { childLogger } from "./logger.js";
import { parseTarget } from "./target.js";

const USAGE = "usage: kubetriage <ns>/<pod> | <ns>/deployment/<name>";

function main(argv: string[]): number {
  const arg = argv[0];
  if (arg === undefined || arg === "-h" || arg === "--help") {
    console.error(USAGE);
    return arg === undefined ? 2 : 0;
  }
  let target;
  try {
    target = parseTarget(arg);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    return 2;
  }
  childLogger().info({ target }, "triage requested");
  console.error("kubetriage: triage is not implemented yet");
  return 2;
}

process.exitCode = main(process.argv.slice(2));
