/** Pure query helpers over a redacted bundle, shared by the rules. */
import type { EvidenceItem, EvidenceKind, EvidenceOf, RedactedEvidenceBundle } from "../types.js";

export type Container = EvidenceOf<"container">;
export type Event = EvidenceOf<"event">;

export function ofKind<K extends EvidenceKind>(b: RedactedEvidenceBundle, kind: K): Array<EvidenceOf<K>> {
  return b.items.filter((i: EvidenceItem): i is EvidenceOf<K> => i.kind === kind);
}

export function podId(pod: string): string {
  return `ev:pod:${pod}`;
}

export function pod(b: RedactedEvidenceBundle, name: string): EvidenceOf<"pod"> | undefined {
  return ofKind(b, "pod").find((p) => p.data.name === name);
}

/** Regular (non-init) containers, in bundle order (the collector puts failing pods first). */
export function containers(b: RedactedEvidenceBundle): Container[] {
  return ofKind(b, "container").filter((c) => !c.data.init);
}

export function log(b: RedactedEvidenceBundle, c: Container, previous: boolean): EvidenceOf<"log"> | undefined {
  return ofKind(b, "log").find((l) => l.data.pod === c.data.pod && l.data.container === c.data.name && l.data.previous === previous);
}

/** Events about a pod, optionally filtered by reason and message. */
export function podEvents(b: RedactedEvidenceBundle, podName: string, reason?: string, message?: RegExp): Event[] {
  return ofKind(b, "event").filter(
    (e) =>
      e.data.involvedObject.kind === "Pod" &&
      e.data.involvedObject.name === podName &&
      (reason === undefined || e.data.reason === reason) &&
      (message === undefined || message.test(e.data.message)),
  );
}

/** Liveness kills: kubelet logs `Killing` "Container x failed liveness probe, will be restarted". */
export function livenessKills(b: RedactedEvidenceBundle, c: Container): Event[] {
  return podEvents(b, c.data.pod, "Killing", new RegExp(`(?:^|\\b)${escape(c.data.name)}\\b.*failed liveness probe`, "i"));
}

export function probeFailures(b: RedactedEvidenceBundle, c: Container, kind: "Readiness" | "Liveness" | "Startup"): Event[] {
  return podEvents(b, c.data.pod, "Unhealthy", new RegExp(`^${kind} probe failed`, "i"));
}

/** Port number of an httpGet/tcpSocket/grpc probe, or undefined (exec, or a named port). */
export function probePort(handler: string): number | undefined {
  const m = /:(\d+)/.exec(handler);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

/** True when the probe targets a numeric port the container does not declare. */
export function probePortUndeclared(c: Container, handler: string): boolean {
  const port = probePort(handler);
  return port !== undefined && c.data.ports.length > 0 && !c.data.ports.includes(port);
}

/** ConfigMaps the pod mounts as volumes (configuration the app reads from files). */
export function mountedConfigMaps(b: RedactedEvidenceBundle): Array<EvidenceOf<"reference">> {
  return ofKind(b, "reference").filter((r) => r.data.refKind === "ConfigMap" && r.data.usedBy.some((u) => u.via === "volume"));
}

export function refId(kind: "Secret" | "ConfigMap", name: string): string {
  return `ev:ref:${kind.toLowerCase()}:${name}`;
}

export function hasItem(b: RedactedEvidenceBundle, id: string): boolean {
  return b.items.some((i) => i.id === id);
}

/** Returns `id` only if the bundle contains it (claims must cite existing evidence). */
export function ifPresent(b: RedactedEvidenceBundle, id: string): string | undefined {
  return hasItem(b, id) ? id : undefined;
}

/** First log line matching `re`, trimmed. */
export function firstLine(text: string, re: RegExp): string | undefined {
  return text.split("\n").find((l) => re.test(l))?.trim();
}

/** Seconds between an ISO timestamp and the bundle's collection time. */
export function ageSeconds(b: RedactedEvidenceBundle, iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  const now = Date.parse(b.collectedAt);
  return Number.isNaN(t) || Number.isNaN(now) ? undefined : (now - t) / 1000;
}

export function ns(b: RedactedEvidenceBundle): string {
  return b.target.namespace;
}

/** `deployment/<name>` owning a pod, via its ReplicaSet item, if collected. */
export function workloadOf(b: RedactedEvidenceBundle, podName: string): string {
  const owner = pod(b, podName)?.data.owner;
  if (owner?.kind === "ReplicaSet") {
    const rs = ofKind(b, "replicaset").find((r) => r.data.name === owner.name);
    if (rs?.data.owner?.kind === "Deployment") return `deployment/${rs.data.owner.name}`;
  }
  if (b.target.kind === "deployment") return `deployment/${b.target.name}`;
  return owner ? `${owner.kind.toLowerCase()}/${owner.name}` : `pod/${podName}`;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
