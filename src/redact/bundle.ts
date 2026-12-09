import { EvidenceBundleSchema, type EvidenceBundle, type RedactedEvidenceBundle } from "../types.js";
import { redactText, redactValueForKey, type RedactionResult } from "./text.js";

/** Fields that hold Kubernetes identifiers and timestamps, never secrets. Left untouched. */
const IDENTIFIER_KEYS = new Set([
  "id",
  "kind",
  "namespace",
  "pod",
  "container",
  "nodeName",
  "phase",
  "type",
  "status",
  "startTime",
  "createdAt",
  "startedAt",
  "finishedAt",
  "firstTimestamp",
  "lastTimestamp",
  "collectedAt",
  "refKind",
  "via",
]);

type Counts = Record<string, number>;

function merge(into: Counts, from: RedactionResult["counts"]): void {
  for (const [k, n] of Object.entries(from)) into[k] = (into[k] ?? 0) + (n ?? 0);
}

function walk(value: unknown, key: string | undefined, counts: Counts): unknown {
  if (typeof value === "string") {
    if (key !== undefined && IDENTIFIER_KEYS.has(key)) return value;
    const r = key === undefined ? redactText(value) : redactValueForKey(key, value);
    merge(counts, r.counts);
    return r.text;
  }
  if (Array.isArray(value)) return value.map((v) => walk(v, undefined, counts));
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // Env var shape {name, value}: the variable name decides whether the value is a secret.
    if (typeof obj.name === "string" && typeof obj.value === "string") {
      const r = redactValueForKey(obj.name, obj.value);
      merge(counts, r.counts);
      const rest = Object.fromEntries(
        Object.entries(obj)
          .filter(([k]) => k !== "value")
          .map(([k, v]) => [k, walk(v, k, counts)]),
      );
      return { ...rest, value: r.text };
    }
    // Record-like maps (ConfigMap data, labels): the map key is the hint.
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, walk(v, k, counts)]));
  }
  return value;
}

/**
 * Returns a redacted copy of the bundle (input untouched). Every string in every evidence item,
 * summaries included, goes through the text redactor; env vars and map entries are also judged
 * by their key name. This is the only function that produces a `RedactedEvidenceBundle`.
 */
export function redactBundle(bundle: EvidenceBundle): RedactedEvidenceBundle {
  const counts: Counts = { ...bundle.redaction.counts };
  const items = bundle.items.map((item) => ({
    id: item.id,
    kind: item.kind,
    summary: walk(item.summary, undefined, counts),
    data: walk(item.data, undefined, counts),
  }));
  const out = EvidenceBundleSchema.parse({ ...bundle, items, redaction: { applied: true, counts } });
  return out as RedactedEvidenceBundle;
}

/**
 * For bundles loaded from disk (fixtures, recorded runs): re-validates and re-redacts. Redaction
 * is idempotent, so a clean bundle comes back unchanged.
 */
export function loadRedactedBundle(json: unknown): RedactedEvidenceBundle {
  return redactBundle(EvidenceBundleSchema.parse(json));
}
