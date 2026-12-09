/**
 * Seeded fake secrets for redaction tests. Generated at runtime from a fixed seed, so tests are
 * reproducible and the repository never contains secret-shaped literals.
 */

/** mulberry32: tiny deterministic PRNG. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const UPPER_NUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
export const HEX = "0123456789abcdef";
export const B64 = ALNUM + "+/";

export class FakeSecrets {
  private readonly rand: () => number;
  constructor(seed = 20261209) {
    this.rand = prng(seed);
  }

  str(len: number, alphabet = ALNUM): string {
    let s = "";
    for (let i = 0; i < len; i++) s += alphabet[Math.floor(this.rand() * alphabet.length)];
    return s;
  }

  /** Mixed-class random string; retried until it has upper, lower and digit. */
  token(len = 40): string {
    for (;;) {
      const s = this.str(len);
      if (/[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s)) return s;
    }
  }

  jwt(): string {
    const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ sub: this.str(8), iat: 1765238400 })}.${this.str(43, ALNUM + "-_")}`;
  }

  awsAccessKeyId(): string {
    return `AKIA${this.str(16, UPPER_NUM)}`;
  }

  awsSecretAccessKey(): string {
    return this.str(40, B64);
  }

  githubToken(): string {
    return `ghp_${this.token(36)}`;
  }

  hexKey(len = 40): string {
    return this.str(len, HEX);
  }

  privateKeyPem(): string {
    const body = Array.from({ length: 4 }, () => this.str(64, B64)).join("\n");
    return `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
  }
}
