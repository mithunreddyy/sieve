import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { crushArray } from "../src/extract/crush.ts";
import { runExtractors } from "../src/index.ts";

const issues = readFileSync(join(import.meta.dir, "../fixtures/json/github-issues.txt"), "utf8");
const id = (v: unknown) => v;
const run = (text: string, budget: number, extra: { intent?: string; pattern?: string } = {}) =>
  runExtractors({ text, isError: false, budget, command: "curl api.example.test/items", ...extra })!;

describe("crushArray", () => {
  test("json crusher keeps the anchored item at a 768 B budget", () => {
    const ex = run(issues, 768, { intent: "the cross-spawn issue" });
    expect(ex.extractor).toBe("json");
    expect(ex.body).toContain('"number": 1251');
    expect(ex.body).toMatch(/… \d+ items \(indexes 0-\d+\) …/);
    expect(Buffer.byteLength(ex.body)).toBeLessThanOrEqual(768);
  });

  test("error items are always kept", () => {
    const rows: unknown[] = Array.from({ length: 200 }, (_, i) => ({
      id: i,
      status: "ok",
      note: `row ${i}`,
    }));
    rows[137] = { id: 137, status: "error", error: "boom" };
    const ex = run(JSON.stringify(rows), 768);
    expect(ex.body).toContain("boom");
    expect(ex.keptVerbatim).toBe(true);
  });

  test("http status 500 and a failed conclusion count as errors", () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ path: `/p${i}`, status: 200 }));
    rows[20] = { path: "/broken", status: 503 };
    const r = crushArray(rows, { anchors: [], budget: 600, reduce: id });
    expect(r.errors).toBe(1);
    expect(r.kept.find((k) => k.index === 20)?.why).toContain("error");
  });

  test("categorical outlier kept", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ n: i, state: i === 41 ? "open" : "closed" }));
    const r = crushArray(rows, { anchors: [], budget: 600, reduce: id });
    expect(r.kept.find((k) => k.index === 41)?.why).toContain("outlier");
  });

  test("numeric outlier kept", () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ route: "/a", ms: 18 + (i % 5) }));
    rows[63] = { route: "/a", ms: 9000 };
    const r = crushArray(rows, { anchors: [], budget: 600, reduce: id });
    expect(r.kept.find((k) => k.index === 63)?.why).toContain("outlier");
  });

  test("summary counts are exact", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ n: i, state: i === 41 ? "open" : "closed" }));
    const r = crushArray(rows, { anchors: [], budget: 600, reduce: id });
    expect(r.summary).toContain("state: closed×59, open×1");
    expect(r.summary).toContain("n: 0–59");
  });

  test("low diversity keeps one head item", () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: i,
      kind: "tick",
      at: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
    }));
    const r = crushArray(rows, { anchors: [], budget: 4096, reduce: id });
    expect(r.distinct).toBe(1);
    expect(r.kept.filter((k) => k.why.includes("head")).map((k) => k.index)).toEqual([0]);
  });

  test("deterministic", () => {
    const a = run(issues, 768, { intent: "the cross-spawn issue" });
    const b = run(issues, 768, { intent: "the cross-spawn issue" });
    expect(a.body).toBe(b.body);
  });

  test("terms common to most items do not anchor", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: i, text: `spawn worker ${i}` }));
    const r = crushArray(rows, { anchors: ["spawn"], budget: 4096, reduce: id });
    expect(r.kept.some((k) => k.why.includes("match"))).toBe(false);
  });
});
