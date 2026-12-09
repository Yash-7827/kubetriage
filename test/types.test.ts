import { describe, expect, it } from "vitest";
import { EvidenceBundleSchema, EvidenceIdSchema, FindingSchema, VerifiedFindingSchema } from "../src/types.js";

const base = {
  schemaVersion: 1,
  target: { kind: "pod", namespace: "ns", name: "p" },
  collectedAt: "2026-12-09T15:00:00.000Z",
  durationMs: 1,
  redaction: { applied: false, counts: {} },
};
const notFound = (id: string) => ({ id, kind: "not-found", summary: "gone", data: { kind: "Pod", namespace: "ns", name: "p" } });

describe("types", () => {
  it("accepts ev:<kind>:<key> ids and rejects others", () => {
    expect(EvidenceIdSchema.safeParse("ev:log:web-1/app:previous").success).toBe(true);
    expect(EvidenceIdSchema.safeParse("event-12").success).toBe(false);
    expect(EvidenceIdSchema.safeParse("ev:pod:has space").success).toBe(false);
  });

  it("rejects bundles with duplicate evidence ids", () => {
    expect(EvidenceBundleSchema.safeParse({ ...base, items: [notFound("ev:notfound:pod:p")] }).success).toBe(true);
    const dup = EvidenceBundleSchema.safeParse({ ...base, items: [notFound("ev:notfound:pod:p"), notFound("ev:notfound:pod:p")] });
    expect(dup.success).toBe(false);
  });

  it("rejects unknown fields on evidence (strict schemas)", () => {
    const extra = { ...notFound("ev:notfound:pod:p"), data: { kind: "Pod", namespace: "ns", name: "p", secretData: "x" } };
    expect(EvidenceBundleSchema.safeParse({ ...base, items: [extra] }).success).toBe(false);
  });

  it("lets a raw Finding carry uncited claims, but a verified one must cite", () => {
    const finding = { rootCause: "oom-killed", summary: "s", confidence: 0.9, claims: [{ text: "c", evidenceIds: [] }] };
    expect(FindingSchema.safeParse(finding).success).toBe(true);
    expect(VerifiedFindingSchema.safeParse(finding).success).toBe(false);
    expect(VerifiedFindingSchema.safeParse({ ...finding, claims: [{ text: "c", evidenceIds: ["ev:pod:p"] }] }).success).toBe(true);
  });
});
