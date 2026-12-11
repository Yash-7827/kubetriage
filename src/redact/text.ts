/**
 * Pure text redaction: regex patterns for known secret shapes, then a Shannon-entropy check for
 * unknown ones. No I/O, no state. Redacted spans become `[REDACTED:<kind>]`; running redactText
 * on already-redacted text changes nothing (idempotent).
 */

export type RedactionKind =
  | "private-key"
  | "jwt"
  | "bearer"
  | "aws-access-key"
  | "vendor-token"
  | "url-password"
  | "env-secret"
  | "high-entropy";

export interface RedactionResult {
  text: string;
  counts: Partial<Record<RedactionKind, number>>;
}

export const marker = (kind: RedactionKind): string => `[REDACTED:${kind}]`;

/**
 * Key names whose values are secrets, in `KEY=value`, `key: value`, `"key": "value"`, `--flag value`
 * and env vars. `pass` and `pw` only as whole word parts (`DB_PASS`, `DB_PW`, not "passed"/"bypass"/"pwm"); `key` only as a
 * suffix after a separator (`SIGNING_KEY`, `tls.key`, not `secretKeyRef` or a field called `key`).
 * Bare `auth` is excluded ("author").
 */
export const SECRET_KEY_RE =
  /(?:password|passwd|passphrase|(?<![A-Za-z])pass(?![A-Za-z])|(?<![A-Za-z])pw(?![A-Za-z])|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|authorization|auth[_-]?token|session[_-]?id|cookie|[_.-]key(?![A-Za-z]))/i;

/** A command-line flag naming a secret whose value is the next argument (`--password`, `-token`). */
export function isSecretFlag(arg: string): boolean {
  return /^--?[A-Za-z0-9_.-]+$/.test(arg) && SECRET_KEY_RE.test(arg) && !/(?:file|path|dir)$/i.test(arg);
}

interface Pattern {
  kind: RedactionKind;
  re: RegExp;
  replace: (m: string, ...groups: string[]) => string;
}

const PATTERNS: Pattern[] = [
  {
    kind: "private-key",
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replace: () => marker("private-key"),
  },
  {
    kind: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
    replace: () => marker("jwt"),
  },
  {
    kind: "vendor-token",
    // GitHub, GitLab, Docker Hub, Hugging Face, npm, Slack, Stripe, Anthropic/OpenAI-style, Google API keys.
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|dckr_pat_[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36}|xox[abprse]-[A-Za-z0-9-]{10,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35})/g,
    replace: () => marker("vendor-token"),
  },
  {
    kind: "aws-access-key",
    re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{16}\b/g,
    replace: () => marker("aws-access-key"),
  },
  {
    kind: "bearer",
    // Scheme names are case-sensitive so the English word "token" in a log line is not a scheme.
    re: /\b(Bearer|bearer|BEARER|Basic|Token)([ \t]+)([A-Za-z0-9._~+/-]{8,}=*)/g,
    replace: (_m, scheme = "", sp = "") => `${scheme}${sp}${marker("bearer")}`,
  },
  {
    kind: "url-password",
    // scheme://user:password@host and scheme://:password@host -> keep user and host. The password
    // runs to the last `@` before the path, so an unescaped `@` inside it is covered too.
    re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)([^\s/]+)(@)/gi,
    replace: (_m, pre = "", pw = "", at = "") => (pw.startsWith("[REDACTED") ? `${pre}${pw}${at}` : `${pre}${marker("url-password")}${at}`),
  },
  {
    kind: "env-secret",
    // KEY=value, KEY: value, "key": "value", --password=value. Separator stays on one line.
    re: new RegExp(
      String.raw`(["']?\b[A-Za-z0-9_.-]*` + SECRET_KEY_RE.source + String.raw`[A-Za-z0-9_.-]*["']?)([ \t]*[=:][ \t]*)("[^"\n]*"|'[^'\n]*'|[^\s,;&"'}\]]+)`,
      "gi",
    ),
    replace: (m, key = "", sep = "", value = "") => {
      const bare = value.replace(/^["']|["']$/g, "");
      // Already redacted, empty, or a scheme word left for the bearer rule.
      if (bare === "" || bare.startsWith("[REDACTED") || /^(bearer|basic|token)$/i.test(bare)) return m;
      // `secretKeyRef:` / `password: null` style keys with structural values are not secrets.
      if (/^(null|true|false|none|\{|\[)$/i.test(bare)) return m;
      const q = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
      return `${key}${sep}${q}${marker("env-secret")}${q}`;
    },
  },
  {
    kind: "env-secret",
    // `--password hunter2`: a secret-named flag followed by its value after whitespace.
    re: new RegExp(String.raw`(^|\s)(--?[A-Za-z0-9_.-]*` + SECRET_KEY_RE.source + String.raw`[A-Za-z0-9_.-]*)([ \t]+)([^\s-][^\s]*)`, "gi"),
    replace: (m, lead = "", flag = "", sp = "", value = "") => {
      if (value.startsWith("[REDACTED") || /(?:file|path|dir)$/i.test(flag)) return m;
      return `${lead}${flag}${sp}${marker("env-secret")}`;
    },
  },
  {
    kind: "env-secret",
    // MySQL/MariaDB clients take the password attached to the flag: `mysql -uroot -phunter2`.
    // Looks at most 20 words past the command, so a long line costs linear time.
    re: /(\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\b(?:[ \t]+[^\s]+){0,20}?[ \t]+-p)([^\s-][^\s]*)/g,
    replace: (m, pre = "", value = "") => (value.startsWith("[REDACTED") ? m : `${pre}${marker("env-secret")}`),
  },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANDIDATE_RE = /[A-Za-z0-9+/_=-]{20,}/g;
/** Long runs preceded by these are identifiers, not secrets (image digests, container ids). */
const SAFE_PREFIX_RE = /(?:sha256:|sha512:|:\/\/)$/;
/** A CamelCase/plain word without digits, or a lowercase Kubernetes name. */
const STRUCTURED_SEGMENT_RE = /^(?:[A-Za-z][a-z]*(?:[A-Z][a-z]*)*|[a-z0-9]([-a-z0-9._]*[a-z0-9])?)$/;

/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * True when `token` looks like a random secret. Kubernetes names are lowercase, so requiring
 * mixed case keeps pod/ReplicaSet names, labels and hostnames out; long hex runs are caught
 * separately (API keys are often hex; image digests and container ids are excluded by prefix).
 */
export function looksRandom(token: string): boolean {
  if (UUID_RE.test(token)) return false;
  // `Pod/web-7d9f-x2kq9`, `ReplicaSet/checkout-6c8f`, `apps/v1`: every segment is a word,
  // a CamelCase kind or a lowercase Kubernetes name. Base64 secrets have random segments.
  if (token.includes("/") && token.split("/").every((seg) => seg === "" || STRUCTURED_SEGMENT_RE.test(seg))) return false;
  const bare = token.replace(/=+$/, "");
  if (/^[0-9a-f]{32,}$/i.test(bare)) return shannonEntropy(bare) >= 3;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(bare)).length;
  // Single-case alphanumeric keys (many vendors issue 32+ lowercase letters and digits). Kubernetes
  // names that long always contain separators, which this requires to be absent.
  if (classes === 2 && /^(?:[a-z0-9]{32,}|[A-Z0-9]{32,})$/.test(bare) && /[0-9]/.test(bare)) return shannonEntropy(bare) >= 4;
  if (classes < 3) return false;
  return shannonEntropy(bare) >= Math.min(4, Math.log2(bare.length) - 0.5);
}

function redactHighEntropy(text: string, counts: RedactionResult["counts"]): string {
  return text.replace(CANDIDATE_RE, (tok, offset: number) => {
    if (SAFE_PREFIX_RE.test(text.slice(Math.max(0, offset - 8), offset))) return tok;
    if (!looksRandom(tok)) return tok;
    counts["high-entropy"] = (counts["high-entropy"] ?? 0) + 1;
    return marker("high-entropy");
  });
}

export function redactText(input: string): RedactionResult {
  const counts: RedactionResult["counts"] = {};
  let text = input;
  for (const p of PATTERNS) {
    text = text.replace(p.re, (...args: unknown[]) => {
      const m = args[0] as string;
      const groups = args.slice(1).filter((g): g is string => typeof g === "string");
      const out = p.replace(m, ...groups);
      if (out !== m) counts[p.kind] = (counts[p.kind] ?? 0) + 1;
      return out;
    });
  }
  text = redactHighEntropy(text, counts);
  return { text, counts };
}

/** A value stored under a secret-looking key (env var name, ConfigMap key) is redacted whole. */
export function redactValueForKey(key: string, value: string): RedactionResult {
  if (SECRET_KEY_RE.test(key) && value !== "" && !value.startsWith("[REDACTED")) {
    return { text: marker("env-secret"), counts: { "env-secret": 1 } };
  }
  return redactText(value);
}
