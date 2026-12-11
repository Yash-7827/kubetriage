import { EvidenceBundleSchema, type EvidenceBundle, type RedactedEvidenceBundle } from "../types.js";
import { isSecretFlag, marker, redactText, redactValueForKey, type RedactionResult } from "./text.js";

/**
 * Fields of our own evidence schema that hold Kubernetes identifiers and timestamps. On structured
 * evidence their key name does not mark them as secret (no whole-value redaction by key), but the
 * value still gets the text patterns: some (event `type`, condition `status`) are free text set by
 * whoever wrote the object, and the patterns leave real names and timestamps intact. Inside a
 * free-form map (below) a key with one of these names is redacted like any other entry.
 */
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

/**
 * Evidence fields whose keys come from the cluster, not from our schema. Nothing under them is
 * skipped as an identifier. In keyed maps (ConfigMap data, labels, node selectors) the entry's key
 * also decides: `SESSION_SECRET: x` is redacted whole. Resource lists hold quantities under keys
 * like `count/secrets`, so they get the text patterns only.
 */
const KEYED_MAP_KEYS = new Set(["data", "labels", "nodeSelector"]);
const QUANTITY_MAP_KEYS = new Set(["requests", "limits", "capacity", "allocatable", "hard", "used"]);

/** structured: our schema; keyed / quantities: cluster-provided maps (see above). */
type Mode = "structured" | "keyed" | "quantities";

function childMode(mode: Mode, key: string): Mode {
  if (mode !== "structured") return mode;
  if (KEYED_MAP_KEYS.has(key)) return "keyed";
  if (QUANTITY_MAP_KEYS.has(key)) return "quantities";
  return "structured";
}

type Counts = Record<string, number>;

function merge(into: Counts, from: RedactionResult["counts"]): void {
  for (const [k, n] of Object.entries(from)) into[k] = (into[k] ?? 0) + (n ?? 0);
}

function walk(value: unknown, key: string | undefined, counts: Counts, mode: Mode): unknown {
  if (typeof value === "string") {
    if (mode === "structured" && key !== undefined && IDENTIFIER_KEYS.has(key)) {
      const r = redactText(value);
      merge(counts, r.counts);
      return r.text;
    }
    const r = key === undefined || mode === "quantities" ? redactText(value) : redactValueForKey(key, value);
    merge(counts, r.counts);
    return r.text;
  }
  if (Array.isArray(value)) return walkArray(value, counts, mode);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // Env var shape {name, value}: the variable name decides whether the value is a secret.
    if (mode === "structured" && typeof obj.name === "string" && typeof obj.value === "string") {
      const r = redactValueForKey(obj.name, obj.value);
      merge(counts, r.counts);
      const rest = Object.fromEntries(
        Object.entries(obj)
          .filter(([k]) => k !== "value")
          .map(([k, v]) => [k, walk(v, k, counts, "structured")]),
      );
      return { ...rest, value: r.text };
    }
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, walk(v, k, counts, childMode(mode, k))]));
  }
  return value;
}

/**
 * Arrays of strings include container commands, where a secret flag and its value are separate
 * elements (`["--password", "hunter2"]`). The element after a secret-named flag is redacted whole.
 */
function walkArray(values: unknown[], counts: Counts, mode: Mode): unknown[] {
  return values.map((v, i) => {
    const prev = values[i - 1];
    if (typeof v === "string" && typeof prev === "string" && isSecretFlag(prev) && v !== "" && !v.startsWith("-") && !v.startsWith("[REDACTED")) {
      counts["env-secret"] = (counts["env-secret"] ?? 0) + 1;
      return marker("env-secret");
    }
    return walk(v, undefined, counts, mode);
  });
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
    summary: walk(item.summary, undefined, counts, "structured"),
    data: walk(item.data, undefined, counts, "structured"),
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
