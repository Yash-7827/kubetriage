import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CASES } from "../fixtures/cases.js";
import { buildFixture, FIXTURE_DIR, serialise } from "../fixtures/build-rule-fixtures.js";

describe("rule fixtures are generated, not hand-edited", () => {
  it.each(CASES.map((c) => [c.file, c] as const))("%s.json matches cases.ts (run `npm run fixtures:rules`)", async (_f, c) => {
    expect(readFileSync(`${FIXTURE_DIR}${c.file}.json`, "utf8")).toBe(serialise(await buildFixture(c)));
  });

  it("every fixture is a redacted bundle", async () => {
    for (const c of CASES) expect((await buildFixture(c)).redaction.applied).toBe(true);
  });
});
