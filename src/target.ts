import { z } from "zod";

/** RFC 1123 label / subdomain names as used by Kubernetes namespaces and objects. */
const k8sName = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/, "must be a valid Kubernetes object name");

export const TriageTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pod"), namespace: k8sName, name: k8sName }),
  z.object({ kind: z.literal("deployment"), namespace: k8sName, name: k8sName }),
]);
export type TriageTarget = z.infer<typeof TriageTargetSchema>;

/** Parses `<ns>/<pod>` or `<ns>/deployment/<name>`. Throws a ZodError or Error on bad input. */
export function parseTarget(input: string): TriageTarget {
  const parts = input.split("/");
  if (parts.length === 2) {
    return TriageTargetSchema.parse({ kind: "pod", namespace: parts[0], name: parts[1] });
  }
  if (parts.length === 3 && parts[1] === "deployment") {
    return TriageTargetSchema.parse({ kind: "deployment", namespace: parts[0], name: parts[2] });
  }
  throw new Error(`invalid target "${input}": expected <ns>/<pod> or <ns>/deployment/<name>`);
}
