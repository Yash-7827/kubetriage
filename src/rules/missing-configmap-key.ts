import { claim, CONFIDENCE, type Rule } from "./types.js";
import { containers, ifPresent, ns, ofKind, podEvents, refId, type Container, type Event } from "./helpers.js";

const NOT_FOUND = /configmaps? "([^"]+)" not found/i;
const NO_KEY = /couldn't find key (\S+) in ConfigMap (?:[^/\s]+\/)?([^\s,]+)/i;

interface Problem {
  name: string;
  key?: string | undefined;
  text?: string;
  events: Event[];
  container?: Container;
}

/** From the kubelet's error (container state or events), the clearest signal. */
function fromKubelet(b: Parameters<Rule["evaluate"]>[0]): Problem | undefined {
  for (const c of containers(b)) {
    const events = [...podEvents(b, c.data.pod, "Failed"), ...podEvents(b, c.data.pod, "FailedMount")].filter(
      (e) => NOT_FOUND.test(e.data.message) || NO_KEY.test(e.data.message),
    );
    const stateMsg = c.data.state.kind === "waiting" ? (c.data.state.message ?? "") : "";
    const text = [stateMsg, ...events.map((e) => e.data.message)].find((t) => NOT_FOUND.test(t) || NO_KEY.test(t));
    if (!text) continue;
    const key = NO_KEY.exec(text);
    return { name: key?.[2] ?? NOT_FOUND.exec(text)?.[1] ?? "", key: key?.[1], text, events, container: c };
  }
  return undefined;
}

/** From the collector's reference check, when there is no kubelet error (yet). */
function fromReferences(b: Parameters<Rule["evaluate"]>[0]): Problem | undefined {
  for (const r of ofKind(b, "reference")) {
    if (r.data.refKind !== "ConfigMap") continue;
    const required = r.data.usedBy.filter((u) => !u.optional);
    if (required.length === 0) continue;
    if (r.data.exists === false) return { name: r.data.name, events: [] };
    const key = r.data.missingKeys.find((k) => required.some((u) => u.key === k || u.via === "envFrom" || u.via === "volume"));
    if (key) return { name: r.data.name, key, events: [] };
  }
  return undefined;
}

/** missing-configmap-key: a ConfigMap, or a key in one, that the pod needs does not exist. */
export const missingConfigMapKey: Rule = {
  name: "missing-configmap-key",
  description: "ConfigMap, or a key in one, referenced by the pod but absent",
  evaluate(b) {
    const kubelet = fromKubelet(b);
    const p = kubelet ?? fromReferences(b);
    if (!p) return null;

    const refCite = ifPresent(b, refId("ConfigMap", p.name));
    const cm = ofKind(b, "configmap").find((m) => m.data.name === p.name);
    const what = p.key ? `key "${p.key}" is missing from ConfigMap "${p.name}"` : `ConfigMap "${p.name}" does not exist`;
    const claims = [];
    if (p.container && p.text) {
      claims.push(claim(`Container ${p.container.data.name} cannot start: ${p.text.replace(/^Error: /, "")}`, p.container.id, ...p.events.map((e) => e.id)));
    }
    if (refCite) claims.push(claim(`The pod spec references ConfigMap ${p.name}; the collector found that ${what}.`, refCite));
    if (cm && p.key) {
      const keys = Object.keys(cm.data.data);
      const near = keys.filter((k) => k.toLowerCase() === p.key?.toLowerCase());
      claims.push(
        claim(
          near.length > 0
            ? `ConfigMap ${p.name} has key "${near.join('", "')}", which differs only in case (keys are case-sensitive).`
            : `ConfigMap ${p.name} has keys: ${keys.join(", ") || "(none)"}.`,
          cm.id,
        ),
      );
    }
    if (claims.length === 0) return null;

    return {
      rule: this.name,
      finding: {
        rootCause: this.name,
        summary: `${p.container ? `Pod ${p.container.data.pod} cannot start because ` : "The pod spec is broken: "}${what}.`,
        confidence: kubelet ? CONFIDENCE.clear : CONFIDENCE.likely,
        claims,
        suggestedFix: p.key
          ? `Add key ${p.key} to ConfigMap ${p.name} (kubectl -n ${ns(b)} edit configmap ${p.name}), or fix the key name in the pod spec`
          : `Create ConfigMap ${p.name} in namespace ${ns(b)} (kubectl -n ${ns(b)} create configmap ${p.name} --from-literal=<key>=<value>), or fix the name in the pod spec`,
      },
    };
  },
};
