/** Typed errors (CLAUDE.md: "Errors: typed errors"). */

/** The API server answered 403 for `verb` on `resource`. Becomes evidence, never a crash. */
export class MissingPermission extends Error {
  override readonly name = "MissingPermission";
  constructor(
    readonly verb: string,
    readonly resource: string,
    readonly namespace?: string,
    detail?: string,
  ) {
    super(`missing permission: ${verb} ${resource}${namespace ? ` in namespace ${namespace}` : ""}${detail ? ` (${detail})` : ""}`);
  }
}

/** kubeconfig/context problems: no context given, unknown context. */
export class KubeConfigError extends Error {
  override readonly name = "KubeConfigError";
}

/** The collection deadline (FR-2) was reached before a step finished. */
export class CollectTimeout extends Error {
  override readonly name = "CollectTimeout";
  constructor(readonly step: string) {
    super(`collection deadline reached during ${step}`);
  }
}

/**
 * HTTP status of a Kubernetes API error, or undefined. client-node v2 throws `ApiException`
 * with a numeric `code`; this duck-types it so test fakes need not construct one.
 */
export function apiStatus(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = err.code;
    if (typeof code === "number" && code >= 100 && code < 600) return code;
  }
  return undefined;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    // ApiException messages embed the whole response body; keep the first line.
    return err.message.split("\n")[0] ?? err.message;
  }
  return String(err);
}
