import { claim, CONFIDENCE, type Rule } from "./types.js";
import { containers, firstLine, livenessKills, log, podEvents, workloadOf } from "./helpers.js";

/** The app cannot reach something outside the pod: the cause is probably not in this pod (scenario 11). */
const DEPENDENCY =
  /connection refused|bad address|no such host|i\/o timeout|dial tcp|could not connect|could not translate host|name or service not known|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed out|unreachable|temporary failure in name resolution/i;
/** The app reports a problem with its own configuration or image. */
const SELF_CONTAINED =
  /not set|is required|missing required|invalid config|invalid configuration|unknown field|unrecognized|no such file|cannot find module|module not found|permission denied|exec format error|panic:|syntax error|parse error|failed to parse|undefined variable|unknown flag|invalid argument/i;
const ERROR_LINE = /error|fatal|panic|exception|traceback|failed/i;

/**
 * crashloop-exit: the container keeps exiting non-zero. OOM kills (oom-killed) and liveness kills
 * (liveness-restart) are excluded. Confidence depends on what the last log says.
 *
 * A loop shows in two states: `waiting: CrashLoopBackOff` during the back-off, and `terminated`
 * from the exit until the back-off starts (seconds, but that is when a fast alert or the eval
 * looks). In the second, `state` is the latest exit and the current log is the crashed run.
 */
export const crashloopExit: Rule = {
  name: "crashloop-exit",
  description: "Container exits non-zero repeatedly, with the cause taken from its log",
  evaluate(b) {
    for (const c of containers(b)) {
      const state = c.data.state;
      const backingOff = state.kind === "waiting" && state.reason === "CrashLoopBackOff";
      const betweenRestarts = state.kind === "terminated" && c.data.restartCount > 0;
      if (!backingOff && !betweenRestarts) continue;
      const last = betweenRestarts ? state : c.data.lastState;
      if (last?.kind !== "terminated" || last.exitCode === 0 || last.reason === "OOMKilled") continue;
      if (livenessKills(b, c).length > 0) continue;

      const l = betweenRestarts ? (log(b, c, false) ?? log(b, c, true)) : (log(b, c, true) ?? log(b, c, false));
      const text = l?.data.text ?? "";
      const exit = last.exitCode ?? "unknown";
      const signal = last.exitCode !== undefined && last.exitCode > 128 ? ` (signal ${last.exitCode - 128})` : "";
      const backoff = podEvents(b, c.data.pod, "BackOff");
      const base = `Container ${c.data.name} in pod ${c.data.pod} keeps exiting with exit code ${exit}${signal} (restarted ${c.data.restartCount} times)`;
      const claims = [
        claim(
          backingOff
            ? `Container ${c.data.name} is in CrashLoopBackOff; last exit code ${exit}, reason ${last.reason ?? "unknown"}.`
            : `Container ${c.data.name} has exited with code ${exit}, reason ${last.reason ?? "unknown"}, after ${c.data.restartCount} restart(s).`,
          c.id,
          ...backoff.map((e) => e.id),
        ),
      ];

      const dep = firstLine(text, DEPENDENCY);
      const self = firstLine(text, SELF_CONTAINED);
      const err = firstLine(text, ERROR_LINE);
      let confidence: number;
      let summary: string;
      let fix: string;
      const workload = workloadOf(b, c.data.pod);

      if (l && dep) {
        confidence = CONFIDENCE.external;
        summary = `${base}: it cannot reach a dependency ("${dep}"). The cause is probably outside this pod.`;
        claims.push(claim(`The log shows a failed connection: "${dep}".`, l.id));
        fix = "Check that the dependency is running and that its Service name, port and DNS resolve from this namespace";
      } else if (l && self) {
        confidence = CONFIDENCE.clear;
        summary = `${base}: "${self}".`;
        claims.push(claim(`The log says: "${self}".`, l.id));
        fix = `Fix the configuration the log names, in ${workload}'s env, args or mounted config; the pod restarts on its own`;
      } else if (l && err) {
        confidence = 0.7;
        summary = `${base}: "${err}".`;
        claims.push(claim(`The log says: "${err}".`, l.id));
        fix = `Investigate the error in the log of ${c.data.name}; kubectl logs --previous shows the crashed run`;
      } else {
        confidence = CONFIDENCE.partial;
        summary = `${base}; the log gives no clear cause.`;
        if (l) claims.push(claim(`The last log lines show no error${text.trim() ? `: "${text.trim().split("\n").at(-1)}"` : ""}.`, l.id));
        fix = `Inspect the crashed run (kubectl logs --previous) and the container's command and env in ${workload}`;
      }
      return { rule: this.name, finding: { rootCause: this.name, summary, confidence, claims, suggestedFix: fix } };
    }
    return null;
  },
};
