import { describe, expect, test } from "bun:test";
import { matchingLines } from "@sieve/core";
import { BASELINES, bm25Scorer, caseOutput, loadCases, runLineEval } from "../src/lines.ts";

// Line-ranking eval (ADR 0031): the shared BM25 scorer must stay at least as good as the rules it
// replaced, on both splits, and the live matcher must still show every answer.
describe("line ranking eval", () => {
  test("cases are well formed: one answer line each", () => {
    for (const c of loadCases()) {
      const n = caseOutput(c)
        .split("\n")
        .filter((l) => l.includes(c.target)).length;
      expect(`${c.id}: ${n}`).toBe(`${c.id}: 1`);
    }
  });

  test("BM25 as match.ts uses it is no worse than the rule it replaced", () => {
    const old = runLineEval(BASELINES.match!);
    const now = runLineEval(bm25Scorer({ maxDfShare: 0.05, splitIdentifiers: true }));
    for (const sp of ["dev", "heldout"] as const) {
      expect(now[sp]!.hit1).toBeGreaterThanOrEqual(old[sp]!.hit1);
      expect(now[sp]!.mrr).toBeGreaterThanOrEqual(old[sp]!.mrr);
    }
  });

  test("matchingLines shows the answer wherever the old rule ranked it in the top 5", () => {
    const old = runLineEval(BASELINES.match!).cases;
    for (const c of loadCases()) {
      const r = old.find((x) => x.id === c.id)!;
      if (r.rank === null || r.rank > 5) continue;
      const note = matchingLines(caseOutput(c), c.query, "") ?? "";
      expect(`${c.id}: ${note.includes(c.target)}`).toBe(`${c.id}: true`);
    }
  });
});
