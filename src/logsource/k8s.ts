import type { CoreV1Api } from "@kubernetes/client-node";
import { withSignal } from "../collector/kube.js";
import type { LogRequest, LogSource } from "./types.js";

/** Reads container logs through the Kubernetes API (`get pods/log`). */
export class K8sLogSource implements LogSource {
  constructor(private readonly core: CoreV1Api) {}

  async tail(req: LogRequest): Promise<string> {
    return this.core.readNamespacedPodLog({
      name: req.pod,
      namespace: req.namespace,
      container: req.container,
      previous: req.previous,
      tailLines: req.tailLines,
      limitBytes: req.limitBytes,
    }, withSignal(req.signal));
  }
}
