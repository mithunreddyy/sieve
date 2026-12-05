import { describe, expect, test } from "bun:test";
import { bm25Lines, lineTerms, rankedLines } from "../src/rank.ts";

describe("lineTerms", () => {
  test("keeps identifiers whole by default", () => {
    expect(lineTerms("PAYMENTS_SERVICE_PORT=8443")).toEqual(["payments_service_port", "8443"]);
  });
  test("splits snake, kebab and camel case on request, folding plurals", () => {
    expect(lineTerms("PAYMENTS_SERVICE_PORT=8443", true)).toEqual([
      "payment",
      "service",
      "port",
      "payments_service_port",
      "8443",
    ]);
    expect(lineTerms("retryBudget", true)).toEqual(["retry", "budget", "retrybudget"]);
  });
});

describe("bm25Lines", () => {
  const lines = [
    "INFO request ok id=1",
    "INFO request ok id=2",
    "ERROR request failed id=3 status=500",
    "INFO request ok id=4",
  ];

  test("rare terms outrank common ones; idf is never negative", () => {
    const s = bm25Lines(lines, ["request", "500"]);
    expect(rankedLines(s)[0]).toBe(2);
    for (const x of s) expect(x).toBeGreaterThanOrEqual(0);
    // "request" is on every line: positive but small (the non-negative idf form).
    expect(s[0]).toBeGreaterThan(0);
    expect(s[0]).toBeLessThan(s[2]!);
  });

  test("maxDfShare drops terms that are on too many lines", () => {
    const s = bm25Lines(lines, ["request"], { maxDfShare: 0.5 });
    expect([...s]).toEqual([0, 0, 0, 0]);
  });

  test("a shorter line with the same term wins (length normalisation)", () => {
    const s = bm25Lines(["port 8443", "port 9000 and many other words follow here", "x"], ["port"]);
    expect(s[0]).toBeGreaterThan(s[1]!);
  });

  test("deterministic, ties broken in reading order", () => {
    const a = bm25Lines(lines, ["ok"]);
    expect([...bm25Lines(lines, ["ok"])]).toEqual([...a]);
    expect(rankedLines(a)).toEqual([0, 1, 3]);
  });

  test("empty input and no matching term give zeros", () => {
    expect(bm25Lines([], ["x"]).length).toBe(0);
    expect([...bm25Lines(lines, ["nothing"])]).toEqual([0, 0, 0, 0]);
  });
});
