/**
 * The agent's tools (FR-6). Read-only by construction: every tool calls a ClusterReader or
 * LogSource method, and those interfaces have no write, exec or Secret methods. Namespaced reads
 * are pinned to the triage target's namespace; the model cannot choose another one. Every fetched
 * object becomes an EvidenceItem, is redacted with the same `redactBundle()` as the collector
 * (CLAUDE.md constraint 3), and gets an evidence id the model can cite (constraint 4).
 */
import { z } from "zod";
import * as map from "../collector/map.js";
import type { ClusterReader } from "../collector/kube.js";
import { capLog } from "../collector/index.js";
import { apiStatus, errorMessage } from "../errors.js";
import type { LlmTool } from "../llm/types.js";
import { LOG_LIMIT_BYTES, LOG_TAIL_LINES, type LogSource } from "../logsource/types.js";
import { redactBundle, redactText } from "../redact/index.js";
import type { EvidenceItem, RedactedEvidenceBundle } from "../types.js";

const k8sName = z.string().regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/).max(253);
const MAX_EVENTS = 30;
const MAX_REPLICASETS = 10;
/** What one tool result may put in the model's context. */
const MAX_RESULT_CHARS = 12_000;

const INPUTS = {
  get_events: z.strictObject({ kind: z.enum(["Pod", "ReplicaSet", "Deployment"]), name: k8sName }),
  get_logs: z.strictObject({ pod: k8sName, container: k8sName, previous: z.boolean(), tail: z.number().int().min(1).max(LOG_TAIL_LINES) }),
  get_owner: z.strictObject({ pod: k8sName }),
  get_rollout_history: z.strictObject({ deployment: k8sName }),
  get_node_conditions: z.strictObject({ node: k8sName }),
};
export type ToolName = keyof typeof INPUTS;
export const TOOL_NAMES = Object.keys(INPUTS) as ToolName[];

const str = (description: string) => ({ type: "string", description });

/** Tool definitions sent to the model. Strict: arguments always match the schema's shape. */
export const READ_ONLY_TOOLS: LlmTool[] = [
  {
    name: "get_events",
    description: "List recent Kubernetes events (newest last) about one object in the target namespace.",
    input_schema: {
      type: "object",
      properties: { kind: { type: "string", enum: ["Pod", "ReplicaSet", "Deployment"] }, name: str("Object name") },
      required: ["kind", "name"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "get_logs",
    description:
      "Read the last `tail` lines (1-200) of a container's log in the target namespace. previous=true reads the last crashed instance. Prefer a small tail (e.g. 50).",
    input_schema: {
      type: "object",
      properties: { pod: str("Pod name"), container: str("Container name"), previous: { type: "boolean" }, tail: { type: "integer" } },
      required: ["pod", "container", "previous", "tail"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "get_owner",
    description: "Get a pod and its controller chain (ReplicaSet, Deployment) in the target namespace.",
    input_schema: { type: "object", properties: { pod: str("Pod name") }, required: ["pod"], additionalProperties: false },
    strict: true,
  },
  {
    name: "get_rollout_history",
    description: "Get a Deployment and its ReplicaSets by revision (newest first), with change-cause, readiness and images.",
    input_schema: { type: "object", properties: { deployment: str("Deployment name") }, required: ["deployment"], additionalProperties: false },
    strict: true,
  },
  {
    name: "get_node_conditions",
    description: "Get a node's conditions (Ready, memory/disk/PID pressure), capacity, allocatable resources and taints.",
    input_schema: { type: "object", properties: { node: str("Node name") }, required: ["node"], additionalProperties: false },
    strict: true,
  },
];

export interface ToolDeps {
  reader: ClusterReader;
  logs: LogSource;
}

export interface ToolOutput {
  /** Text for the tool_result block. */
  content: string;
  isError: boolean;
}

/**
 * Runs tools for one agent run and owns the evidence it gathers. Known ids start as the bundle's;
 * every new item is added under a unique id, so a claim can cite anything the model was shown.
 */
export class ToolRunner {
  private readonly known = new Map<string, EvidenceItem>();
  readonly gathered: EvidenceItem[] = [];
  readonly redactionCounts: Record<string, number> = {};
  private seq = 0;

  constructor(
    private readonly bundle: RedactedEvidenceBundle,
    private readonly deps: ToolDeps,
  ) {
    for (const item of bundle.items) this.known.set(item.id, item);
  }

  has(id: string): boolean {
    return this.known.has(id);
  }

  get ns(): string {
    return this.bundle.target.namespace;
  }

  /** Never throws: bad input, RBAC denials and API errors come back as error results. */
  async run(name: string, input: unknown, signal: AbortSignal): Promise<ToolOutput> {
    if (!(name in INPUTS)) return error(`unknown tool "${name}"; available: ${TOOL_NAMES.join(", ")}`);
    const parsed = INPUTS[name as ToolName].safeParse(input);
    if (!parsed.success) return error(`invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    try {
      const raw = await this.fetch(name as ToolName, parsed.data as never, signal);
      const items = this.admit(raw);
      return { content: render(items), isError: false };
    } catch (err) {
      const status = apiStatus(err);
      if (status === 403) return error(`permission denied (RBAC): ${errorMessage(err)}`);
      if (status === 404) return error("not found");
      if (signal.aborted) return error("timed out");
      return error(`cluster read failed: ${errorMessage(err)}`);
    }
  }

  private async fetch(name: ToolName, input: never, signal: AbortSignal): Promise<EvidenceItem[]> {
    const { reader, logs } = this.deps;
    const ns = this.ns;
    switch (name) {
      case "get_events": {
        const { kind, name: obj } = input as z.infer<typeof INPUTS.get_events>;
        const events = await reader.listEvents(ns, `involvedObject.kind=${kind},involvedObject.name=${obj}`, signal);
        return events
          .sort((a, b) => (map.eventTime(a) ?? "").localeCompare(map.eventTime(b) ?? ""))
          .slice(-MAX_EVENTS)
          .map((e) => {
            const data = map.eventData(e);
            return { id: "ev:event:agent", kind: "event" as const, summary: map.eventSummary(data), data };
          });
      }
      case "get_logs": {
        const { pod, container, previous, tail } = input as z.infer<typeof INPUTS.get_logs>;
        const raw = await logs.tail({ namespace: ns, pod, container, previous, tailLines: tail, limitBytes: LOG_LIMIT_BYTES, signal });
        const { text, lineCount, truncated } = capLog(raw);
        const which = previous ? "previous" : "current";
        return [
          {
            id: `ev:log:${pod}/${container}:${which}`,
            kind: "log",
            summary: `${previous ? "Previous" : "Current"} log of ${pod}/${container} (last ${lineCount} lines${truncated ? ", truncated" : ""})`,
            data: { pod, container, previous, text, lineCount, truncated },
          },
        ];
      }
      case "get_owner": {
        const { pod } = input as z.infer<typeof INPUTS.get_owner>;
        const p = await reader.getPod(ns, pod, signal);
        const pd = map.podData(p);
        const out: EvidenceItem[] = [{ id: `ev:pod:${pod}`, kind: "pod", summary: map.podSummary(pd), data: pd }];
        if (pd.owner?.kind === "ReplicaSet") {
          const rs = await reader.getReplicaSet(ns, pd.owner.name, signal);
          const rd = map.replicaSetData(rs);
          out.push({ id: `ev:replicaset:${rd.name}`, kind: "replicaset", summary: map.replicaSetSummary(rd), data: rd });
          if (rd.owner?.kind === "Deployment") {
            const dep = await reader.getDeployment(ns, rd.owner.name, signal);
            const dd = map.deploymentData(dep);
            out.push({ id: `ev:deployment:${dd.name}`, kind: "deployment", summary: map.deploymentSummary(dd), data: dd });
          }
        }
        return out;
      }
      case "get_rollout_history": {
        const { deployment } = input as z.infer<typeof INPUTS.get_rollout_history>;
        const dep = await reader.getDeployment(ns, deployment, signal);
        const dd = map.deploymentData(dep);
        const out: EvidenceItem[] = [{ id: `ev:deployment:${dd.name}`, kind: "deployment", summary: map.deploymentSummary(dd), data: dd }];
        const selector = map.selectorString(dep);
        if (selector) {
          const rss = (await reader.listReplicaSets(ns, selector, signal))
            .map(map.replicaSetData)
            .filter((r) => r.owner?.kind === "Deployment" && r.owner.name === dd.name)
            .sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0))
            .slice(0, MAX_REPLICASETS);
          for (const rd of rss) out.push({ id: `ev:replicaset:${rd.name}`, kind: "replicaset", summary: map.replicaSetSummary(rd), data: rd });
        }
        return out;
      }
      case "get_node_conditions": {
        const { node } = input as z.infer<typeof INPUTS.get_node_conditions>;
        const nd = map.nodeData(await reader.getNode(node, signal));
        return [{ id: `ev:node:${nd.name}`, kind: "node", summary: map.nodeSummary(nd), data: nd }];
      }
    }
  }

  /**
   * Redacts fetched items, then gives each an id: the natural id if unused, the existing item if
   * identical to what is already known, otherwise a fresh `@a<n>` id (newer data, same object).
   */
  private admit(raw: EvidenceItem[]): EvidenceItem[] {
    if (raw.length === 0) return [];
    const redacted = redactBundle({
      schemaVersion: 1,
      target: this.bundle.target,
      collectedAt: this.bundle.collectedAt,
      durationMs: 0,
      // Temporary unique ids so the bundle schema accepts duplicates such as "ev:event:agent".
      items: raw.map((item, i) => ({ ...item, id: `ev:tmp:${i}` })),
      redaction: { applied: false, counts: {} },
    });
    for (const [k, v] of Object.entries(redacted.redaction.counts)) this.redactionCounts[k] = (this.redactionCounts[k] ?? 0) + v;

    return redacted.items.map((item, i) => {
      const natural = raw[i]!.id;
      const existing = this.known.get(natural) ?? this.findEqual(item);
      if (existing && JSON.stringify(existing.data) === JSON.stringify(item.data)) return existing;
      const id = natural === "ev:event:agent" ? `ev:event:a${++this.seq}` : this.known.has(natural) ? `${natural}@a${++this.seq}` : natural;
      const admitted: EvidenceItem = { ...item, id };
      this.known.set(id, admitted);
      this.gathered.push(admitted);
      return admitted;
    });
  }

  /** An already-known event with identical data (events have no natural id). */
  private findEqual(item: EvidenceItem): EvidenceItem | undefined {
    if (item.kind !== "event") return undefined;
    const json = JSON.stringify(item.data);
    for (const k of this.known.values()) if (k.kind === "event" && JSON.stringify(k.data) === json) return k;
    return undefined;
  }
}

/** Error text can quote cluster data (API messages), so it is redacted like evidence. */
function error(message: string): ToolOutput {
  return { content: redactText(message).text, isError: true };
}

/** Evidence as JSON for the model, newest log lines kept if it must be shortened. */
export function render(items: EvidenceItem[]): string {
  if (items.length === 0) return JSON.stringify({ evidence: [], note: "nothing found" });
  let json = JSON.stringify({ evidence: items });
  if (json.length <= MAX_RESULT_CHARS) return json;
  const shortened = items.map((i) =>
    i.kind === "log" && i.data.text.length > MAX_RESULT_CHARS / 2
      ? { ...i, data: { ...i.data, text: `[earlier lines omitted]\n${i.data.text.slice(-MAX_RESULT_CHARS / 2)}` } }
      : i,
  );
  json = JSON.stringify({ evidence: shortened });
  return json.length <= MAX_RESULT_CHARS ? json : `${json.slice(0, MAX_RESULT_CHARS)}... [result truncated]`;
}
