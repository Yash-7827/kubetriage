// Eval harness entry point (`make eval`). Scoring lands on Day 6 (see PLAYBOOK.md);
// for now this only lists the scenarios it will score and exits non-zero.
import { listScenarios } from "./scenarios.js";

const scenarios = listScenarios();
for (const s of scenarios) {
  console.log(`${s.namespace}\texpected=${s.expected.rootCause}\tpath=${s.expected.expectedPath}`);
}
console.error(`\n${scenarios.length} scenarios found. The eval harness lands on Day 6; nothing was scored.`);
process.exitCode = 1;
