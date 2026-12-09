import { claim, CONFIDENCE, type Rule } from "./types.js";
import { containers, ifPresent, ns, ofKind, podEvents, refId, type Event } from "./helpers.js";

const NOT_FOUND = /secrets? "([^"]+)" not found/i;
const NO_KEY = /couldn't find key (\S+) in Secret (?:[^/\s]+\/)?([^\s,]+)/i;

/**
 * missing-secret: a pod references a Secret, or a key of one, that does not exist. Secrets are
 * never read (CLAUDE.md constraint 2), so this is detected from the kubelet's error alone.
 */
export const missingSecret: Rule = {
  name: "missing-secret",
  description: "Pod references a Secret (or a key in one) that does not exist",
  evaluate(b) {
    for (const c of containers(b)) {
      const events: Event[] = [...podEvents(b, c.data.pod, "Failed"), ...podEvents(b, c.data.pod, "FailedMount")].filter(
        (e) => NOT_FOUND.test(e.data.message) || NO_KEY.test(e.data.message),
      );
      const stateMsg = c.data.state.kind === "waiting" ? (c.data.state.message ?? "") : "";
      const text = [stateMsg, ...events.map((e) => e.data.message)].find((t) => NOT_FOUND.test(t) || NO_KEY.test(t));
      if (!text) continue;

      const key = NO_KEY.exec(text);
      const name = key?.[2] ?? NOT_FOUND.exec(text)?.[1] ?? "";
      const ref = ofKind(b, "reference").find((r) => r.data.refKind === "Secret" && r.data.name === name);
      const refCite = ifPresent(b, refId("Secret", name));
      const what = key ? `key "${key[1]}" is missing from Secret "${name}"` : `Secret "${name}" does not exist`;
      const keys = key ? [key[1]] : [...new Set((ref?.data.usedBy ?? []).map((u) => u.key).filter((k) => k !== undefined))];
      const literals = (keys.length > 0 ? keys : ["<key>"]).map((k) => `--from-literal=${k}=<value>`).join(" ");

      const claims = [
        claim(`Container ${c.data.name} cannot start: ${text.replace(/^Error: /, "")}`, c.id, ...events.map((e) => e.id)),
      ];
      if (ref && refCite) {
        const uses = ref.data.usedBy.map((u) => `${u.via}${u.key ? ` key ${u.key}` : ""}${u.optional ? " (optional)" : ""}`).join(", ");
        claims.push(claim(`The pod spec references Secret ${name} via ${uses}.`, refCite));
      }

      return {
        rule: this.name,
        finding: {
          rootCause: this.name,
          summary: `Pod ${c.data.pod} cannot start because ${what}.`,
          confidence: CONFIDENCE.clear,
          claims,
          suggestedFix: key
            ? `Add key ${key[1]} to Secret ${name} in namespace ${ns(b)}, or fix the key name in the pod's secretKeyRef`
            : `Create the Secret, e.g. kubectl -n ${ns(b)} create secret generic ${name} ${literals}, or fix the Secret name in the pod spec`,
        },
      };
    }
    return null;
  },
};
