import { claim, CONFIDENCE, type Rule } from "./types.js";
import { containers, ns, podEvents, workloadOf } from "./helpers.js";

const PULL_REASONS = new Set(["ImagePullBackOff", "ErrImagePull", "InvalidImageName", "ErrImageNeverPull"]);

type Cause = { summary: string; confidence: number; fix: (img: string, name: string, workload: string, ns: string) => string };

const fixImage: Cause["fix"] = (_img, name, workload, n) =>
  `Correct the image reference, e.g. kubectl -n ${n} set image ${workload} ${name}=<existing image:tag>`;

/** Ordered: denied before not-found, because Docker Hub says "repository does not exist or may require 'docker login'". */
const CAUSES: Array<[RegExp, Cause]> = [
  [
    /pull access denied|unauthorized|authentication required|access to the resource is denied|403 Forbidden/i,
    {
      summary: "access was denied by the registry (the repository is private, or does not exist)",
      confidence: CONFIDENCE.clear,
      fix: (img, _name, workload, n) =>
        `Check the image name; if the repository is private, create a registry Secret and reference it in ` +
        `spec.template.spec.imagePullSecrets of ${workload}, e.g. kubectl -n ${n} create secret docker-registry regcred ` +
        `--docker-server=<registry> --docker-username=<user> --docker-password=<password> (image ${img})`,
    },
  ],
  [/manifest unknown|not found|does not exist|no such image|name unknown/i, { summary: "the image or tag does not exist", confidence: CONFIDENCE.clear, fix: fixImage }],
  [/InvalidImageName|invalid reference format/i, { summary: "the image reference is malformed", confidence: CONFIDENCE.clear, fix: fixImage }],
  [
    /toomanyrequests|rate limit|429 Too Many/i,
    {
      summary: "the registry's pull rate limit was hit (transient, outside the pod)",
      confidence: CONFIDENCE.partial,
      fix: (_img, _name, workload) => `Authenticate pulls (imagePullSecrets on ${workload}) or use a mirror; the pull will be retried`,
    },
  ],
  [
    /i\/o timeout|TLS handshake timeout|no such host|connection refused|context deadline exceeded|network is unreachable/i,
    {
      summary: "the registry could not be reached (network or DNS, outside the pod)",
      confidence: CONFIDENCE.partial,
      fix: () => "Check the node's network, DNS and proxy access to the registry; the pull will be retried",
    },
  ],
];

/** image-pull-backoff: the kubelet cannot pull the container's image. */
export const imagePullBackoff: Rule = {
  name: "image-pull-backoff",
  description: "Image cannot be pulled (bad tag, private registry, rate limit or unreachable registry)",
  evaluate(b) {
    for (const c of containers(b)) {
      const { state } = c.data;
      if (state.kind !== "waiting" || !PULL_REASONS.has(state.reason ?? "")) continue;

      const failed = podEvents(b, c.data.pod, "Failed", /Failed to pull image|InvalidImageName|ErrImage/i).filter(
        (e) => !/^Error: (ErrImagePull|ImagePullBackOff)$/.test(e.data.message), // the bare echo adds nothing
      );
      const backoff = podEvents(b, c.data.pod, "BackOff", /pulling image/i);
      const text = [state.reason, state.message, ...failed.map((e) => e.data.message)].join("\n");
      const found = CAUSES.find(([re]) => re.test(text));
      const cause: Cause = found?.[1] ?? {
        summary: "the reason is not in the collected events",
        confidence: CONFIDENCE.partial,
        fix: fixImage,
      };
      const workload = workloadOf(b, c.data.pod);
      const claims = [
        claim(`Container ${c.data.name} is waiting with reason ${state.reason} for image ${c.data.image}.`, c.id, ...backoff.map((e) => e.id)),
      ];
      const detail = failed.find((e) => found?.[0].test(e.data.message)) ?? failed[0];
      if (detail) claims.push(claim(`The kubelet reports: ${detail.data.message}`, detail.id));

      return {
        rule: this.name,
        finding: {
          rootCause: this.name,
          summary: `Image ${c.data.image} for container ${c.data.name} cannot be pulled: ${cause.summary}.`,
          confidence: cause.confidence,
          claims,
          suggestedFix: cause.fix(c.data.image, c.data.name, workload, ns(b)),
        },
      };
    }
    return null;
  },
};
