# 5. Redaction

Logs, env vars, commands and ConfigMaps can contain passwords and tokens. Redaction replaces
them with markers like `[REDACTED:jwt]` **before** the rules, the LLM or a report sees the
evidence. It is made of pure functions with no I/O.

| File | Role |
|------|------|
| [`src/redact/text.ts`](../../src/redact/text.ts) | `redactText()`: pattern rules, then high-entropy detection |
| [`src/redact/bundle.ts`](../../src/redact/bundle.ts) | `redactBundle()`: walks every string in every evidence item |
| [`src/redact/index.ts`](../../src/redact/index.ts) | Public exports |

## Where redaction sits

```mermaid
flowchart LR
  K8S[("Kubernetes API")] --> COL["collector"]
  COL -- "EvidenceBundle<br/>(raw)" --> RB["redactBundle()"]
  RB -- "RedactedEvidenceBundle" --> RULES["rules"]
  RB -- "RedactedEvidenceBundle" --> AGENT["agent prompt"]
  AGENT -- "tool call" --> TOOLS["agent tools"]
  TOOLS -- "fetched items" --> RB2["redactBundle()<br/>(ToolRunner.admit)"]
  RB2 --> AGENT
  TOOLS -- "error text" --> RT["redactText()"] --> AGENT
  AGENT --> LLM[("LLM")]
  RB --> REPORT["report"]
```

Three things make it hard to skip redaction:

1. **Type brand.** `RedactedEvidenceBundle` can only be made by `redactBundle()` (or
   `loadRedactedBundle()` for files). Rules, the agent and the LLM code accept only this type.
2. **Agent tools redact too.** Every item an agent tool fetches goes through `redactBundle()`
   before the model sees it, and tool error messages (which can quote API text) through
   `redactText()`.
3. **Ids are not touched.** Only `summary` and `data` are walked, so citations still match.

## Text redaction: `redactText()`

The patterns run in order, then high-entropy detection runs on what is left. Each replacement is
counted by kind, and the counts end up in `bundle.redaction.counts`.

```mermaid
flowchart TD
  IN["input text"] --> P1["private-key<br/>-----BEGIN … PRIVATE KEY----- block"]
  P1 --> P2["jwt<br/>eyJ….eyJ….sig"]
  P2 --> P3["vendor-token<br/>ghp_, github_pat_, glpat-, dckr_pat_, hf_, npm_,<br/>xox?-, sk_live_/rk_test_, sk-/sk-ant-, AIza"]
  P3 --> P4["aws-access-key<br/>AKIA/ASIA/… + 16 chars"]
  P4 --> P5["bearer<br/>Bearer|Basic|Token &lt;credential&gt;"]
  P5 --> P6["url-password<br/>scheme://user:PASSWORD@host"]
  P6 --> P7["env-secret<br/>KEY=value · key: value · &quot;key&quot;: &quot;value&quot;<br/>when KEY matches SECRET_KEY_RE"]
  P7 --> P8["env-secret<br/>--password value"]
  P8 --> P9["env-secret<br/>mysql … -pPASSWORD (bounded to 20 words)"]
  P9 --> HE["high-entropy<br/>runs of 20+ token chars that look random"]
  HE --> OUT["redacted text + counts"]
```

### Secret key names

`SECRET_KEY_RE` decides whether a key or flag name holds a secret. It matches `password`,
`passwd`, `passphrase`, `secret`, `token`, `api_key`/`apikey`, `access_key`, `private_key`,
`client_secret`, `credential(s)`, `authorization`, `auth_token`, `session_id`, `cookie`, and:

- `pass`, `pw`, `pwd` only as whole word parts (`DB_PASS`, `DB_PW`), not inside `bypass` or
  `passed`;
- `key` only as a suffix after a separator (`SIGNING_KEY`, `tls.key`), not `secretKeyRef` or a
  field called `key`;
- not bare `auth` (it would match `author`).

The `env-secret` patterns skip values that are already redacted, empty, a scheme word (left for
the bearer rule) or structural (`null`, `true`, `false`, `{`, `[`). Flags ending in `file`,
`path` or `dir` are not secrets (`--password-file /etc/pw`).

### High-entropy detection

Anything left that is a run of 20+ characters from `[A-Za-z0-9+/_=-]` is a candidate.
`looksRandom()` decides whether it is a secret while keeping Kubernetes names, UUIDs and digests:

```mermaid
flowchart TD
  T["candidate run (20+ chars)"] --> D{"preceded by sha256:, sha512: or ://?"}
  D -- yes --> KEEP["keep"]
  D -- no --> U{"UUID?"}
  U -- yes --> KEEP
  U -- no --> S{"contains '/' and every segment is a word,<br/>CamelCase kind or lowercase k8s name?"}
  S -- yes --> KEEP
  S -- no --> H{"hex, 32+ chars?"}
  H -- yes --> HE1{"entropy ≥ 3?"}
  HE1 -- yes --> RED["[REDACTED:high-entropy]"]
  HE1 -- no --> KEEP
  H -- no --> C{"single-case letters + digits, 32+,<br/>no separators?"}
  C -- yes --> HE2{"entropy ≥ 4?"}
  HE2 -- yes --> RED
  HE2 -- no --> KEEP
  C -- no --> M{"lower + upper + digits<br/>(3 character classes)?"}
  M -- no --> KEEP
  M -- yes --> HE3{"entropy ≥ min(4, log2(len) − 0.5)?"}
  HE3 -- yes --> RED
  HE3 -- no --> KEEP
```

Kubernetes object names are lowercase with separators, so requiring three character classes (or
a long separator-free single-case run) keeps them out of the high-entropy rule.

## Bundle redaction: `redactBundle()`

`redactBundle()` returns a redacted copy (the input is not changed). It walks `summary` and `data`
of every item. Strings are treated differently depending on where they are:

```mermaid
flowchart TD
  W["walk(value, key, mode)"] --> T{"type"}
  T -- string --> M{"mode / key"}
  M -- "structured + identifier key<br/>(id, kind, namespace, pod, phase,<br/>status, type, timestamps, …)" --> RT1["redactText(value)<br/>(patterns only; the key name<br/>does not make it secret)"]
  M -- "quantities map<br/>(requests, limits, capacity,<br/>allocatable, hard, used)" --> RT2["redactText(value)"]
  M -- "any other key" --> RK["redactValueForKey(key, value):<br/>secret-looking key → whole value redacted,<br/>else redactText"]
  T -- array --> A["walkArray: an element after a<br/>secret flag (--password) is redacted whole"]
  T -- object --> O{"env var shape<br/>{name, value}?"}
  O -- yes --> EV["judge value by the variable's name"]
  O -- no --> CH["recurse; data / labels / nodeSelector<br/>switch to 'keyed' mode"]
```

| Mode | Applies to | Rule |
|------|------------|------|
| structured | our own schema fields | identifier fields get text patterns only; other fields are judged by key name too |
| keyed | `data` (ConfigMap values), `labels`, `nodeSelector` | the cluster chose the keys, so `SESSION_SECRET: x` is redacted whole |
| quantities | `requests`, `limits`, `capacity`, `allocatable`, `hard`, `used` | keys like `count/secrets` are not secret names; text patterns only |

Identifier fields still go through `redactText`: some of them (an event's `type`, a condition's
`status`) are free text set by whoever wrote the object, and could carry a secret.

## Examples

| Before | After |
|--------|-------|
| `DATABASE_URL=postgres://app:s3cr3t@db:5432/app` | `DATABASE_URL=postgres://app:[REDACTED:url-password]@db:5432/app` |
| env `{ name: "API_TOKEN", value: "abc123" }` | `{ name: "API_TOKEN", value: "[REDACTED:env-secret]" }` |
| command `["app", "--password", "hunter2"]` | `["app", "--password", "[REDACTED:env-secret]"]` |
| `Authorization: Bearer 9f8e7d6c5b4a` | `Authorization: Bearer [REDACTED:bearer]` |
| `mysql -uroot -phunter2 shop` | `mysql -uroot -p[REDACTED:env-secret] shop` |
| `image: app@sha256:9f86d0…` | unchanged (digest prefix) |
| `pod web-7d9f8c6b5-x2kq9` | unchanged (Kubernetes name) |

## Performance

All patterns are linear in the input. The mysql pattern looks at most 20 words past the command,
which keeps a 120k-character line at about 6 ms (an earlier unbounded version took over 500 ms).
Tests for this and for every pattern are in [`test/redact.test.ts`](../../test/redact.test.ts).
