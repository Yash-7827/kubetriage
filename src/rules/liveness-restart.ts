import { claim, CONFIDENCE, type Rule } from "./types.js";
import { containers, livenessKills, log, mountedConfigMaps, probeFailures, probePort, probePortUndeclared, workloadOf } from "./helpers.js";

/**
 * liveness-restart: the kubelet keeps killing the container because its liveness probe fails.
 * Keyed on the `Killing ... failed liveness probe` event, not on exit code 137 (OOM and other
 * SIGKILLs give 137 too).
 */
export const livenessRestart: Rule = {
  name: "liveness-restart",
  description: "Liveness probe failing and the kubelet restarting the container",
  evaluate(b) {
    for (const c of containers(b)) {
      const kills = livenessKills(b, c);
      if (kills.length === 0) continue;
      const probe = c.data.livenessProbe;
      const failures = probeFailures(b, c, "Liveness");
      const killCount = kills.reduce((n, e) => n + e.data.count, 0);
      const handler = probe?.handler ?? "(probe not in the spec)";
      const port = probe ? probePort(probe.handler) : undefined;
      const prev = log(b, c, true);
      const workload = workloadOf(b, c.data.pod);

      const claims = [
        claim(`The kubelet killed container ${c.data.name} ${killCount} times for failing its liveness probe (${handler}).`, ...kills.map((e) => e.id), c.id),
        claim(`It has restarted ${c.data.restartCount} times.`, c.id),
      ];
      if (failures[0]) claims.push(claim(`Probe failure: ${failures[0].data.message}`, ...failures.map((e) => e.id)));
      if (prev?.data.text.trim()) claims.push(claim(`The app was still logging before the kill: "${prev.data.text.trim().split("\n").at(-1)}".`, prev.id));

      const cms = mountedConfigMaps(b);
      const undeclared = probe !== undefined && probePortUndeclared(c, probe.handler);
      const declared = port !== undefined && c.data.ports.includes(port);
      let confidence: number = CONFIDENCE.clear;
      let summary: string;
      let fix: string;

      if (undeclared) {
        summary = `Liveness probe of container ${c.data.name} targets port ${port}, which the container does not declare (${c.data.ports.join(", ")}); the kubelet keeps restarting it.`;
        claims.push(claim(`The probe targets port ${port}; the container declares port(s) ${c.data.ports.join(", ")}.`, c.id));
        fix = `Point livenessProbe at the port the app listens on in ${workload}`;
      } else {
        const delay = probe?.initialDelaySeconds;
        summary =
          `The liveness probe (${handler}) of container ${c.data.name} fails and the kubelet keeps restarting it` +
          `${delay !== undefined ? `; initialDelaySeconds=${delay} may be shorter than the app's start-up` : ""}.`;
        fix =
          `Add a startupProbe (or raise livenessProbe.initialDelaySeconds / failureThreshold) for container ${c.data.name} in ${workload} ` +
          `so the app can finish starting; check that ${handler} answers once it is up`;
        if (declared && cms.length > 0) {
          // Scenario 12: the probe looks right, so the app may be listening elsewhere because of its config.
          confidence = CONFIDENCE.partial;
          const names = cms.map((r) => r.data.name).join(", ");
          summary =
            `The liveness probe (${handler}) of container ${c.data.name} fails and the kubelet keeps restarting it, although port ${port} is declared; ` +
            `the mounted ConfigMap ${names} may make the app listen elsewhere, or start-up may be too slow.`;
          fix = `Compare the port the app is configured to listen on (ConfigMap ${names}) with the probe; if they match, add a startupProbe in ${workload}`;
          claims.push(
            claim(
              `The probe port ${port} is declared, and the pod mounts ConfigMap ${cms.map((r) => r.data.name).join(", ")}, which may change what the app listens on.`,
              c.id,
              ...cms.map((r) => r.id),
            ),
          );
        }
      }
      return { rule: this.name, finding: { rootCause: this.name, summary, confidence, claims, suggestedFix: fix } };
    }
    return null;
  },
};
