import { KubeConfig } from "@kubernetes/client-node";
import { KubeConfigError } from "../errors.js";

export interface KubeConfigOptions {
  /** Explicit kube context. Falls back to $KUBE_CONTEXT. */
  context?: string | undefined;
}

/**
 * Loads a KubeConfig for an explicitly named context, or in-cluster config when running in a pod
 * (KUBERNETES_SERVICE_HOST set and no context given). Never uses the kubeconfig's *current*
 * context: on developer machines it often points at a production cluster (CLAUDE.md "Cluster
 * safety"). The context is selected in memory only; the kubeconfig file is never written.
 *
 * Reads process.env (KUBE_CONTEXT, KUBECONFIG, KUBERNETES_SERVICE_HOST/PORT) because client-node
 * reads it too; tests stub process.env.
 */
export function loadKubeConfig(opts: KubeConfigOptions = {}): { kc: KubeConfig; source: string } {
  const context = opts.context ?? process.env.KUBE_CONTEXT;
  const kc = new KubeConfig();
  if (context) {
    kc.loadFromDefault();
    if (!kc.getContextObject(context)) {
      throw new KubeConfigError(`kube context "${context}" not found in kubeconfig`);
    }
    kc.setCurrentContext(context);
    return { kc, source: `context:${context}` };
  }
  if (process.env.KUBERNETES_SERVICE_HOST) {
    kc.loadFromCluster();
    return { kc, source: "in-cluster" };
  }
  throw new KubeConfigError(
    "no kube context: pass --context <name> or set KUBE_CONTEXT (the kubeconfig's current context is never used)",
  );
}
