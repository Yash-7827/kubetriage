import { KubeConfig } from "@kubernetes/client-node";
import { KubeConfigError } from "../errors.js";

export interface KubeConfigOptions {
  /** Explicit kube context. Falls back to $KUBE_CONTEXT. */
  context?: string | undefined;
  env?: NodeJS.ProcessEnv;
}

/**
 * Loads a KubeConfig for an explicitly named context, or in-cluster config when running in a pod.
 * Never uses the kubeconfig's *current* context: on developer machines it often points at a
 * production cluster (CLAUDE.md "Cluster safety"). The context is selected in memory only; the
 * kubeconfig file is never written.
 */
export function loadKubeConfig(opts: KubeConfigOptions = {}): { kc: KubeConfig; source: string } {
  const env = opts.env ?? process.env;
  const context = opts.context ?? env.KUBE_CONTEXT;
  const kc = new KubeConfig();
  if (context) {
    kc.loadFromDefault();
    if (!kc.getContextObject(context)) {
      throw new KubeConfigError(`kube context "${context}" not found in kubeconfig`);
    }
    kc.setCurrentContext(context);
    return { kc, source: `context:${context}` };
  }
  if (env.KUBERNETES_SERVICE_HOST) {
    kc.loadFromCluster();
    return { kc, source: "in-cluster" };
  }
  throw new KubeConfigError(
    "no kube context: pass --context <name> or set KUBE_CONTEXT (the kubeconfig's current context is never used)",
  );
}
