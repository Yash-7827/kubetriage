/** Hard caps for every log fetch (Day 2 spec: 200 lines / 32 KB per container stream). */
export const LOG_TAIL_LINES = 200;
export const LOG_LIMIT_BYTES = 32 * 1024;

export interface LogRequest {
  namespace: string;
  pod: string;
  container: string;
  /** Logs of the previous (crashed) container instance. */
  previous: boolean;
  tailLines: number;
  limitBytes: number;
  /** Aborts the underlying request (collection deadline). */
  signal?: AbortSignal;
}

/**
 * Pluggable log backend (SOW §4). v1 ships only `K8sLogSource`; cloud backends
 * (Cloud Logging, CloudWatch, Azure Monitor) are v2.
 */
export interface LogSource {
  tail(req: LogRequest): Promise<string>;
}
