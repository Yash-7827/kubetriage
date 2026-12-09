import { claim, CONFIDENCE, type Rule } from "./types.js";
import { containers, log, ns, podEvents, podId, workloadOf } from "./helpers.js";

/**
 * oom-killed: the kernel OOM killer stopped a container (reason OOMKilled), and it has not
 * recovered. Exit code 137 alone is not enough: liveness kills and `kill -9` also give 137.
 */
export const oomKilled: Rule = {
  name: "oom-killed",
  description: "Container terminated with reason OOMKilled and is not running and ready",
  evaluate(b) {
    for (const c of containers(b)) {
      const { state, lastState } = c.data;
      const term = state.reason === "OOMKilled" ? state : lastState?.reason === "OOMKilled" ? lastState : undefined;
      if (!term) continue;
      if (state.kind === "running" && c.data.ready) continue; // OOMKilled once, recovered since

      const limit = c.data.limits.memory;
      const workload = workloadOf(b, c.data.pod);
      const prev = log(b, c, true);
      const lastLine = prev?.data.text.trim().split("\n").at(-1);
      const backoff = podEvents(b, c.data.pod, "BackOff");
      const claims = [
        claim(`Container ${c.data.name} last terminated with reason OOMKilled (exit code ${term.exitCode ?? 137}).`, c.id),
        claim(
          limit ? `Its memory limit is ${limit}.` : "It has no memory limit, so the node ran out of memory or the pod's cgroup did.",
          c.id,
        ),
        claim(`It has restarted ${c.data.restartCount} times and is not ready.`, c.id, podId(c.data.pod), ...backoff.map((e) => e.id)),
      ];
      if (prev && lastLine) claims.push(claim(`Last log line before the kill: "${lastLine}".`, prev.id));

      return {
        rule: this.name,
        finding: {
          rootCause: this.name,
          summary: `Container ${c.data.name} in pod ${c.data.pod} is being OOMKilled${limit ? ` at its ${limit} memory limit` : " (no memory limit set)"}.`,
          confidence: CONFIDENCE.clear,
          claims,
          suggestedFix:
            `Raise resources.limits.memory for container ${c.data.name} in ${workload}` +
            `${limit ? ` (now ${limit})` : ""}, or reduce the app's memory use, e.g. ` +
            `kubectl -n ${ns(b)} set resources ${workload} -c ${c.data.name} --limits=memory=<higher>`,
        },
      };
    }
    return null;
  },
};
