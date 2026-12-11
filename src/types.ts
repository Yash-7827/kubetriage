import { z } from "zod";
import { TriageTargetSchema } from "./target.js";

/**
 * Evidence ids are stable and human-readable: `ev:<kind>:<key>`, e.g. `ev:pod:web-7d9f-x2kq9`,
 * `ev:log:web-7d9f-x2kq9/web:previous`, `ev:event:3`. Collecting the same cluster state twice
 * yields the same ids, so findings and fixtures can cite them.
 */
export const EvidenceIdSchema = z.string().regex(/^ev:[a-z-]+:\S+$/, "evidence id must look like ev:<kind>:<key>");
export type EvidenceId = z.infer<typeof EvidenceIdSchema>;

const Condition = z.strictObject({
  type: z.string(),
  status: z.string(),
  reason: z.string().optional(),
  message: z.string().optional(),
});

const ContainerState = z.strictObject({
  kind: z.enum(["waiting", "running", "terminated", "unknown"]),
  reason: z.string().optional(),
  message: z.string().optional(),
  exitCode: z.number().int().optional(),
  signal: z.number().int().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
});
export type ContainerState = z.infer<typeof ContainerState>;

const ResourceList = z.record(z.string(), z.string());

const Probe = z.strictObject({
  /** e.g. "httpGet :8080/healthz", "tcpSocket :5432", "exec cat /tmp/ready". */
  handler: z.string(),
  initialDelaySeconds: z.number().int().optional(),
  periodSeconds: z.number().int().optional(),
  timeoutSeconds: z.number().int().optional(),
  failureThreshold: z.number().int().optional(),
});

const EnvVar = z.strictObject({
  name: z.string(),
  /** Literal value (redacted before rules/LLM). */
  value: z.string().optional(),
  /** Where the value comes from, e.g. `secretKeyRef db-credentials/password`. Never the value. */
  from: z.string().optional(),
});

const ObjectRef = z.strictObject({ kind: z.string(), name: z.string() });

// ---- Evidence item payloads, one per kind -------------------------------------------------

const PodData = z.strictObject({
  namespace: z.string(),
  name: z.string(),
  phase: z.string(),
  reason: z.string().optional(),
  message: z.string().optional(),
  nodeName: z.string().optional(),
  startTime: z.string().optional(),
  createdAt: z.string().optional(),
  deletionRequested: z.boolean(),
  owner: ObjectRef.optional(),
  qosClass: z.string().optional(),
  restartPolicy: z.string().optional(),
  nodeSelector: z.record(z.string(), z.string()),
  tolerations: z.array(z.string()),
  conditions: z.array(Condition),
});

const ContainerData = z.strictObject({
  pod: z.string(),
  name: z.string(),
  init: z.boolean(),
  image: z.string(),
  ready: z.boolean(),
  started: z.boolean().optional(),
  restartCount: z.number().int(),
  state: ContainerState,
  lastState: ContainerState.optional(),
  requests: ResourceList,
  limits: ResourceList,
  ports: z.array(z.number().int()),
  readinessProbe: Probe.optional(),
  livenessProbe: Probe.optional(),
  startupProbe: Probe.optional(),
  command: z.array(z.string()),
  env: z.array(EnvVar),
  envFrom: z.array(z.string()),
});

const EventData = z.strictObject({
  type: z.string(),
  reason: z.string(),
  message: z.string(),
  count: z.number().int(),
  involvedObject: ObjectRef,
  source: z.string().optional(),
  firstTimestamp: z.string().optional(),
  lastTimestamp: z.string().optional(),
});

const LogData = z.strictObject({
  pod: z.string(),
  container: z.string(),
  previous: z.boolean(),
  /** Last lines of the log, capped (see LOG_TAIL_LINES / LOG_LIMIT_BYTES). */
  text: z.string(),
  lineCount: z.number().int(),
  truncated: z.boolean(),
});

const ReplicaSetData = z.strictObject({
  name: z.string(),
  revision: z.number().int().optional(),
  changeCause: z.string().optional(),
  owner: ObjectRef.optional(),
  createdAt: z.string().optional(),
  replicas: z.number().int(),
  readyReplicas: z.number().int(),
  availableReplicas: z.number().int(),
  images: z.array(z.string()),
});

const DeploymentData = z.strictObject({
  name: z.string(),
  revision: z.number().int().optional(),
  changeCause: z.string().optional(),
  replicas: z.number().int(),
  updatedReplicas: z.number().int(),
  readyReplicas: z.number().int(),
  availableReplicas: z.number().int(),
  unavailableReplicas: z.number().int(),
  strategy: z.string().optional(),
  progressDeadlineSeconds: z.number().int().optional(),
  images: z.array(z.string()),
  conditions: z.array(Condition),
});

const NodeData = z.strictObject({
  name: z.string(),
  unschedulable: z.boolean(),
  conditions: z.array(Condition),
  capacity: ResourceList,
  allocatable: ResourceList,
  taints: z.array(z.string()),
  labels: z.record(z.string(), z.string()),
});

const QuotaData = z.strictObject({
  name: z.string(),
  hard: ResourceList,
  used: ResourceList,
});

const ReferenceUse = z.strictObject({
  container: z.string().optional(),
  via: z.enum(["env", "envFrom", "volume", "imagePullSecret"]),
  key: z.string().optional(),
  optional: z.boolean(),
});

const ReferenceData = z.strictObject({
  refKind: z.enum(["Secret", "ConfigMap"]),
  name: z.string(),
  /** true/false when checked. Always null for Secrets: they are never read (CLAUDE.md constraint 2). */
  exists: z.boolean().nullable(),
  /** Referenced keys missing from an existing ConfigMap. */
  missingKeys: z.array(z.string()),
  usedBy: z.array(ReferenceUse),
});

const ConfigMapData = z.strictObject({
  name: z.string(),
  /** Values are size-capped (4 KB) and redacted; at most 30 keys. */
  data: z.record(z.string(), z.string()),
  /** Keys whose value was cut at 4 KB, or that were left out past the 30-key cap. */
  truncatedKeys: z.array(z.string()),
});

const MissingPermissionData = z.strictObject({
  verb: z.string(),
  resource: z.string(),
  namespace: z.string().optional(),
  name: z.string().optional(),
  message: z.string(),
});

const NotFoundData = z.strictObject({
  kind: z.string(),
  namespace: z.string(),
  name: z.string(),
});

const CollectionErrorData = z.strictObject({
  step: z.string(),
  message: z.string(),
  status: z.number().int().optional(),
});

function item<K extends string, D extends z.ZodType>(kind: K, data: D) {
  return z.strictObject({
    id: EvidenceIdSchema,
    kind: z.literal(kind),
    /** One-line human summary; shown in reports and given to the LLM. */
    summary: z.string(),
    data,
  });
}

export const EvidenceItemSchema = z.discriminatedUnion("kind", [
  item("pod", PodData),
  item("container", ContainerData),
  item("event", EventData),
  item("log", LogData),
  item("replicaset", ReplicaSetData),
  item("deployment", DeploymentData),
  item("node", NodeData),
  item("quota", QuotaData),
  item("reference", ReferenceData),
  item("configmap", ConfigMapData),
  item("missing-permission", MissingPermissionData),
  item("not-found", NotFoundData),
  item("collection-error", CollectionErrorData),
]);
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;
export type EvidenceKind = EvidenceItem["kind"];
export type EvidenceOf<K extends EvidenceKind> = Extract<EvidenceItem, { kind: K }>;

export const EvidenceBundleSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    target: TriageTargetSchema,
    collectedAt: z.string(),
    durationMs: z.number().nonnegative(),
    items: z.array(EvidenceItemSchema),
    redaction: z.strictObject({
      applied: z.boolean(),
      /** Number of redactions per kind, e.g. { jwt: 1, "env-secret": 2 }. */
      counts: z.record(z.string(), z.number().int().nonnegative()),
    }),
  })
  .superRefine((bundle, ctx) => {
    const seen = new Set<string>();
    for (const it of bundle.items) {
      if (seen.has(it.id)) ctx.addIssue({ code: "custom", message: `duplicate evidence id ${it.id}` });
      seen.add(it.id);
    }
  });
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>;

declare const redactedBrand: unique symbol;
/**
 * A bundle that has been through `redactBundle()`. Rules, the agent and the LLM layer accept only
 * this type, so un-redacted evidence cannot reach them without a cast (CLAUDE.md constraint 3).
 */
export type RedactedEvidenceBundle = EvidenceBundle & { readonly [redactedBrand]: true };

// ---- Findings and reports ------------------------------------------------------------------

export const RootCauseSchema = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "kebab-case label");

/** A claim as produced by a rule or the LLM. The verifier drops claims with no valid citation. */
export const ClaimSchema = z.strictObject({
  text: z.string().min(1),
  evidenceIds: z.array(EvidenceIdSchema),
});
export type Claim = z.infer<typeof ClaimSchema>;

export const CitedClaimSchema = ClaimSchema.extend({ evidenceIds: z.array(EvidenceIdSchema).min(1) });
export type CitedClaim = z.infer<typeof CitedClaimSchema>;

export const FindingSchema = z.strictObject({
  rootCause: RootCauseSchema,
  summary: z.string().min(1),
  confidence: z.number().min(0).max(1),
  claims: z.array(ClaimSchema),
  /** Suggested command or change. Text only; never executed (CLAUDE.md constraint 1). */
  suggestedFix: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const VerifiedFindingSchema = FindingSchema.extend({
  claims: z.array(CitedClaimSchema).min(1),
  /** Set by the verifier when the suggested fix should not be run as-is (destructive, chained, not kubectl). */
  fixWarning: z.string().optional(),
});
export type VerifiedFinding = z.infer<typeof VerifiedFindingSchema>;

export const TriagePathSchema = z.enum(["rules", "llm", "fallback"]);
export type TriagePath = z.infer<typeof TriagePathSchema>;

/** What the verifier removed (FR-7, SOW §8 "the report notes the removal"). */
export const DroppedClaimSchema = z.strictObject({
  /** claim: a claim with no valid citation; finding: a finding left with no cited claim; citation: an unknown id removed from a kept claim. */
  kind: z.enum(["claim", "finding", "citation"]),
  /** Root cause of the finding it belonged to. */
  rootCause: z.string(),
  text: z.string(),
  reason: z.string(),
});
export type DroppedClaim = z.infer<typeof DroppedClaimSchema>;

/** A finding whose confidence the verifier lowered because some of its claims were dropped. */
export const DowngradeSchema = z.strictObject({
  rootCause: z.string(),
  from: z.number().min(0).max(1),
  to: z.number().min(0).max(1),
  reason: z.string(),
});
export type Downgrade = z.infer<typeof DowngradeSchema>;

export const ReportFlagSchema = z.enum(["llm_unavailable", "budget_exhausted", "ambiguous"]);
export type ReportFlag = z.infer<typeof ReportFlagSchema>;

export const ReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  traceId: z.string(),
  target: TriageTargetSchema,
  generatedAt: z.string(),
  path: TriagePathSchema,
  /** The rule engine's confidence threshold for this run. */
  threshold: z.number().min(0).max(1),
  finding: VerifiedFindingSchema.nullable(),
  alternatives: z.array(VerifiedFindingSchema).max(2),
  droppedClaims: z.array(DroppedClaimSchema),
  downgraded: z.array(DowngradeSchema),
  flags: z.array(ReportFlagSchema),
  missingPermissions: z.array(z.strictObject({ verb: z.string(), resource: z.string(), namespace: z.string().optional() })),
  /** The evidence items cited by the finding and alternatives. */
  evidence: z.array(EvidenceItemSchema),
  /** The LLM agent's run, when it was called. */
  llm: z
    .strictObject({
      provider: z.string(),
      model: z.string(),
      steps: z.number().int().nonnegative(),
      calls: z.number().int().nonnegative(),
      outcome: z.enum(["ok", "fallback"]),
      /** Fallback reason (timeout, llm_error, budget_exhausted, ...) and its message. */
      reason: z.string().optional(),
      message: z.string().optional(),
    })
    .nullable(),
  usage: z.strictObject({
    /** All input tokens: uncached, cache reads and cache writes. */
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative(),
  }),
  durationMs: z.number().nonnegative(),
});
export type Report = z.infer<typeof ReportSchema>;
