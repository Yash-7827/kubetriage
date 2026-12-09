import { claim, CONFIDENCE, type Rule } from "./types.js";
import { containers, firstLine, log, ns, ofKind, type Container } from "./helpers.js";

const FAILING_WAIT = new Set(["CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "CreateContainerConfigError", "CreateContainerError", "InvalidImageName", "RunContainerError"]);

function failing(c: Container): boolean {
  const { state, lastState } = c.data;
  if (state.kind === "waiting" && FAILING_WAIT.has(state.reason ?? "")) return true;
  if (state.kind === "terminated" && state.exitCode !== 0) return true;
  return !c.data.ready && c.data.restartCount > 0 && lastState?.kind === "terminated" && lastState.exitCode !== 0;
}

/**
 * bad-rollout: the newest ReplicaSet of a Deployment is unhealthy while an older revision is
 * still ready. Outranks the per-pod rules (0.92 vs <= 0.85): rolling back is the fastest fix
 * whatever the per-pod cause, which is cited as supporting evidence.
 */
export const badRollout: Rule = {
  name: "bad-rollout",
  description: "New ReplicaSet unhealthy while the previous one is healthy",
  evaluate(b) {
    for (const d of ofKind(b, "deployment")) {
      const rss = ofKind(b, "replicaset")
        .filter((r) => r.data.owner?.kind === "Deployment" && r.data.owner.name === d.data.name && r.data.revision !== undefined)
        .sort((x, y) => (y.data.revision ?? 0) - (x.data.revision ?? 0));
      const [next, ...older] = rss;
      const prev = older.find((r) => r.data.readyReplicas > 0);
      if (!next || !prev || next.data.readyReplicas >= next.data.replicas) continue;

      const pods = new Set(ofKind(b, "pod").filter((p) => p.data.owner?.kind === "ReplicaSet" && p.data.owner.name === next.data.name).map((p) => p.data.name));
      const bad = containers(b).filter((c) => pods.has(c.data.pod) && failing(c));
      const stalled = d.data.conditions.find((c) => c.type === "Progressing" && c.status === "False" && c.reason === "ProgressDeadlineExceeded");
      if (bad.length === 0 && !stalled) continue;

      const rev = (r: typeof next) => `revision ${r.data.revision}${r.data.changeCause ? ` ("${r.data.changeCause}")` : ""}`;
      const claims = [
        claim(`ReplicaSet ${next.data.name} (${rev(next)}) has ${next.data.readyReplicas}/${next.data.replicas} pods ready.`, next.id),
        claim(`ReplicaSet ${prev.data.name} (${rev(prev)}) still has ${prev.data.readyReplicas}/${prev.data.replicas} pods ready.`, prev.id),
      ];
      if (stalled) claims.push(claim(`Deployment ${d.data.name} reports Progressing=False (ProgressDeadlineExceeded): ${stalled.message ?? ""}`.trim(), d.id));
      const images = (r: typeof next) => r.data.images.join(", ");
      if (images(next) !== images(prev)) claims.push(claim(`The image changed from ${images(prev)} to ${images(next)}.`, prev.id, next.id));

      const first = bad[0];
      let why = "";
      if (first) {
        const st = first.data.state;
        claims.push(claim(`Container ${first.data.name} in new pod ${first.data.pod} is ${st.kind}${st.reason ? ` ${st.reason}` : ""}.`, ...bad.map((c) => c.id)));
        why = `, container ${first.data.name} is ${st.reason ?? st.kind}`;
        const l = log(b, first, true) ?? log(b, first, false);
        const line = l && firstLine(l.data.text, /error|fatal|panic|invalid|unknown|failed|not set/i);
        if (l && line) {
          claims.push(claim(`Its log says: "${line}".`, l.id));
          why += `; log: ${line}`;
        }
      }

      return {
        rule: this.name,
        finding: {
          rootCause: this.name,
          summary:
            `Deployment ${d.data.name} ${rev(next)} is failing (${next.data.readyReplicas}/${next.data.replicas} ready${why}) ` +
            `while ${rev(prev)} is still healthy; roll back, then fix the new revision.`,
          confidence: CONFIDENCE.rollout,
          claims,
          suggestedFix: `kubectl -n ${ns(b)} rollout undo deployment/${d.data.name} --to-revision=${prev.data.revision}`,
        },
      };
    }
    return null;
  },
};
