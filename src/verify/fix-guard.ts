/**
 * Flags suggested fixes a reader should not paste as-is. Fixes are never executed (constraint 1),
 * but an on-call engineer may copy one, and an LLM fix can be steered by text in the evidence
 * (prompt injection in a log line). The fix is kept and the report shows the warning.
 *
 * Allow-list, not deny-list: a fix passes only if every kubectl command in it is a routine,
 * reviewable change (ROUTINE below), and a fix written as a command is one line of plain kubectl:
 * no other program, no shell chaining, pipes, redirects or substitutions, no URLs.
 */

/** Global flags that take the next token as their value. */
const VALUE_FLAGS = new Set(["-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--user", "-s", "--server", "-v", "--v", "-l", "--selector", "-c", "--container"]);

/** Routine verbs (and sub-verbs). `set image` only with a `<placeholder>`: a concrete image cannot be checked here. */
const ROUTINE: Record<string, true | readonly string[]> = {
  get: true,
  describe: true,
  logs: true,
  top: true,
  explain: true,
  events: true,
  edit: true,
  label: true,
  annotate: true,
  scale: true,
  rollout: ["undo", "restart", "status", "history"],
  set: ["resources", "env", "image"],
  create: ["configmap", "secret"],
};

/** Programs a fix may start with; anything starting with one of these is a command, not prose. */
const COMMAND_START = /^(?:sudo|kubectl|helm|docker|sh|bash|zsh|curl|wget|rm|mv|cp|chmod|chown|dd|mkfs|aws|gcloud|az|eval|exec|python3?|node|perl)\b/;
/** Leading `VAR=value` assignments (`KUBECONFIG=x kubectl ...`). */
const ENV_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/;
/** Command separators, pipes, redirects, substitutions, after `<placeholders>` are removed. */
const SHELL = /[;&|`<>]|\$\(|\$\{/;
const PLACEHOLDER = /<[^<>\n]*>/g;

/** The verb, sub-verb and arguments of the kubectl command starting at `words[0] === "kubectl"`. */
function parseKubectl(words: string[]): { verb: string; sub: string; args: string[] } {
  let i = 1;
  while (i < words.length && words[i]!.startsWith("-")) {
    const w = words[i]!;
    if (w.includes("=") || (!w.startsWith("--") && w.length > 2)) i += 1; // --flag=x, -nshop
    else i += VALUE_FLAGS.has(w) ? 2 : 1;
  }
  const verb = (words[i] ?? "").replace(/[^a-z-]/g, "");
  const rest = words.slice(i + 1);
  const sub = (rest.find((w) => !w.startsWith("-")) ?? "").replace(/[^a-z-]/g, "");
  return { verb, sub, args: rest };
}

function kubectlProblem(words: string[]): string | undefined {
  const { verb, sub, args } = parseKubectl(words);
  const allowed = ROUTINE[verb];
  if (!allowed) return `uses \`kubectl ${verb || "?"}\`, which is not a routine change`;
  if (allowed !== true && !allowed.includes(sub)) return `uses \`kubectl ${verb} ${sub || "?"}\`, which is not a routine change`;
  if (args.some((a) => /^(?:--force|--all|--all-namespaces|-A|--grace-period=0)$/.test(a))) return "uses a force or all-resources flag";
  if (verb === "scale" && args.some((a) => /^--replicas=0+$/.test(a))) return "scales to zero replicas";
  if (verb === "set" && sub === "image" && !args.some((a) => a.includes("<"))) return "sets a concrete image, which cannot be checked; confirm it in the registry";
  return undefined;
}

export function fixWarning(fix: string): string | undefined {
  const text = fix.trim();
  const lines = text.split(/\r?\n/).map((l) => l.trim().replace(ENV_PREFIX, ""));
  const commandLines = lines.filter((l) => COMMAND_START.test(l));
  if (commandLines.length > 0) {
    if (lines.length > 1) return "spans several lines";
    const command = COMMAND_START.exec(commandLines[0]!)![0];
    if (command !== "kubectl") return `is a \`${command}\` command, not a kubectl change to the workload`;
    if (/:\/\//.test(text)) return "contains a URL";
    if (SHELL.test(text.replace(PLACEHOLDER, "x"))) return "chains shell commands, pipes, redirects or substitutes output";
  }
  // Every kubectl command, in a command fix or quoted in prose advice, must be routine.
  const words = text.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    if (words[i]!.replace(/^[(`"']+/, "") !== "kubectl") continue;
    const problem = kubectlProblem(["kubectl", ...words.slice(i + 1)]);
    if (problem) return problem;
  }
  return undefined;
}
