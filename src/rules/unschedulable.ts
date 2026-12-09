import { claim, CONFIDENCE, type Rule } from "./types.js";
import { containers, ofKind, podEvents, workloadOf } from "./helpers.js";

interface Cause {
  re: RegExp;
  describe: (m: RegExpMatchArray[]) => string;
  confidence: number;
  fix: (workload: string, m: RegExpMatchArray[]) => string;
}

const CAUSES: Cause[] = [
  {
    re: /Insufficient (\S+?)[.,]?(?=\s|$)/g,
    describe: (m) => `insufficient ${[...new Set(m.map((x) => x[1]))].join(", ")} on every node`,
    confidence: CONFIDENCE.clear,
    fix: (w, m) => `Lower resources.requests.${m[0]?.[1] ?? "cpu"} in ${w} to fit the node's allocatable capacity, or add capacity`,
  },
  {
    re: /didn't match (?:Pod's )?node (?:affinity\/selector|selector|affinity)/g,
    describe: () => "no node matches its node selector / affinity",
    confidence: CONFIDENCE.clear,
    fix: (w) => `Fix spec.template.spec.nodeSelector / affinity in ${w}, or label a node to match`,
  },
  {
    re: /untolerated taint|had taint/g,
    describe: () => "every node has a taint the pod does not tolerate",
    confidence: CONFIDENCE.clear,
    fix: (w) => `Add a matching toleration in ${w}, or schedule onto untainted nodes`,
  },
  {
    re: /Too many pods/g,
    describe: () => "every node is at its pod limit",
    confidence: CONFIDENCE.clear,
    fix: () => "Add nodes or raise the kubelet's maxPods",
  },
  {
    re: /unbound immediate PersistentVolumeClaims|persistentvolumeclaim "[^"]+" not found|volume node affinity conflict/g,
    describe: () => "a PersistentVolumeClaim is unbound or unusable",
    confidence: CONFIDENCE.partial,
    fix: () => "Check the PVC's status and StorageClass (kubectl get pvc); the scheduler waits for it to bind",
  },
];

/** unschedulable: the scheduler cannot place the pod (resources, selector, taints, volumes). */
export const unschedulable: Rule = {
  name: "unschedulable",
  description: "Pod Pending because no node fits (resources, selector, taints or volumes)",
  evaluate(b) {
    for (const p of ofKind(b, "pod")) {
      if (p.data.phase !== "Pending" || p.data.nodeName) continue;
      const cond = p.data.conditions.find((c) => c.type === "PodScheduled");
      if (cond?.status === "True") continue;
      const events = podEvents(b, p.data.name, "FailedScheduling");
      if (cond?.reason !== "Unschedulable" && events.length === 0) continue;

      const message = cond?.message ?? events.at(-1)?.data.message ?? "";
      const hit = CAUSES.map((c) => ({ c, m: [...message.matchAll(c.re)] })).find((x) => x.m.length > 0);
      const workload = workloadOf(b, p.data.name);
      const nodes = ofKind(b, "node");
      const claims = [claim(`Pod ${p.data.name} is Pending and unscheduled: ${message || "(no scheduler message)"}`, p.id, ...events.map((e) => e.id))];

      if (hit && hit.c === CAUSES[0]) {
        const own = containers(b).filter((c) => c.data.pod === p.data.name);
        const reqs = own.map((c) => `${c.data.name} ${Object.entries(c.data.requests).map(([k, v]) => `${k}=${v}`).join(" ") || "(none)"}`).join("; ");
        const alloc = nodes.map((n) => `${n.data.name} cpu=${n.data.allocatable.cpu ?? "?"} memory=${n.data.allocatable.memory ?? "?"}`).join("; ");
        if (own.length > 0) claims.push(claim(`Requests: ${reqs}.`, ...own.map((c) => c.id)));
        if (nodes.length > 0) claims.push(claim(`Node allocatable: ${alloc}.`, ...nodes.map((n) => n.id)));
      } else if (hit && nodes.length > 0) {
        const sel = Object.entries(p.data.nodeSelector).map(([k, v]) => `${k}=${v}`).join(", ");
        const taints = nodes.flatMap((n) => n.data.taints);
        claims.push(
          claim(
            `Pod nodeSelector: ${sel || "(none)"}; tolerations: ${p.data.tolerations.join(", ") || "(none)"}; node taints: ${taints.join(", ") || "(none)"}.`,
            p.id,
            ...nodes.map((n) => n.id),
          ),
        );
      }

      return {
        rule: this.name,
        finding: {
          rootCause: this.name,
          summary: `Pod ${p.data.name} cannot be scheduled: ${hit ? hit.c.describe(hit.m) : "see the scheduler message"}.`,
          confidence: hit ? hit.c.confidence : CONFIDENCE.likely,
          claims,
          suggestedFix: hit ? hit.c.fix(workload, hit.m) : `Read the FailedScheduling message and adjust ${workload}'s scheduling constraints`,
        },
      };
    }
    return null;
  },
};
