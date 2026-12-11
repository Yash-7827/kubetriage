import { claim, CONFIDENCE, type Rule } from "./types.js";
import { ageSeconds, containers, livenessKills, mountedConfigMaps, probeFailures, probePort, probePortUndeclared, workloadOf } from "./helpers.js";

/** Kubernetes defaults (periodSeconds 10, failureThreshold 3) plus slack for a slow first response. */
const GRACE_SECONDS = 10;

/**
 * readiness-failing: the container runs but its readiness probe keeps failing, so it never gets
 * traffic. Not while it is still starting, and not when liveness is also killing it
 * (liveness-restart covers that).
 */
export const readinessFailing: Rule = {
  name: "readiness-failing",
  description: "Readiness probe failing while the container is running",
  evaluate(b) {
    for (const c of containers(b)) {
      const probe = c.data.readinessProbe;
      if (!probe || c.data.state.kind !== "running" || c.data.ready) continue;
      const failures = probeFailures(b, c, "Readiness");
      if (failures.length === 0 || livenessKills(b, c).length > 0) continue;

      // Still starting? Not once failureThreshold failures are recorded: the kubelet has then marked
      // the pod unready, whatever the age.
      const threshold = probe.failureThreshold ?? 3;
      const count = failures.reduce((n, e) => n + e.data.count, 0);
      const window = (probe.initialDelaySeconds ?? 0) + (probe.periodSeconds ?? 10) * threshold + GRACE_SECONDS;
      const age = ageSeconds(b, c.data.state.startedAt);
      if (age !== undefined && age < window && count < threshold) continue;

      const ports = c.data.ports.join(", ");
      const port = probePort(probe.handler);
      const claims = [
        claim(`Container ${c.data.name} is running but not ready${age === undefined ? "" : ` after ${Math.round(age)}s`}.`, c.id),
        claim(`Its readiness probe (${probe.handler}) has failed ${count} times: ${failures[0]?.data.message ?? ""}`, ...failures.map((e) => e.id)),
      ];
      let confidence: number = CONFIDENCE.likely;
      let summary = `Readiness probe of container ${c.data.name} (${probe.handler}) keeps failing, so pod ${c.data.pod} never becomes ready.`;
      let fix = `Check that the app answers ${probe.handler} once started; adjust readinessProbe in ${workloadOf(b, c.data.pod)} to match`;

      if (probePortUndeclared(c, probe.handler)) {
        confidence = CONFIDENCE.clear;
        summary = `Readiness probe of container ${c.data.name} targets port ${port}, but the container declares port ${ports}; pod ${c.data.pod} never becomes ready.`;
        claims.push(claim(`The probe targets port ${port}; the container declares port(s) ${ports}.`, c.id));
        fix = `Point readinessProbe at the port the app listens on (declared: ${ports}) in ${workloadOf(b, c.data.pod)}`;
      } else {
        const cms = mountedConfigMaps(b);
        if (cms.length > 0) {
          confidence = CONFIDENCE.partial;
          claims.push(
            claim(
              `The probe port is declared, and the pod mounts ConfigMap ${cms.map((r) => r.data.name).join(", ")}, which may configure what the app listens on.`,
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
