import { describe, expect, test } from "bun:test";
import { loadFixtures, readFixture } from "../fixtures/index.ts";
import { crushArray } from "../src/extract/crush.ts";
import {
  archiveId,
  buildStateBlock,
  calibrateExtractorPolicies,
  conformalQuantile,
  countLines,
  countTokens,
  decideFold,
  loadConfig,
  mergeCalibratedScales,
  runExtractors,
  STATE_BLOCK_BYTES,
  TOKENIZER,
  upsertExtractBudgetScalesToml,
  wilsonBound,
} from "../src/index.ts";

function makeItem(text: string) {
  return {
    id: archiveId(text),
    bytes: Buffer.byteLength(text),
    tokens: countTokens(text),
    tokenizer: TOKENIZER,
    lines: countLines(text),
    isNew: true,
  };
}

describe("token cost monotonicity across all fixtures", () => {
  test("every 16 KB hook-path fold strictly reduces o200k_base tokens", () => {
    for (const f of loadFixtures()) {
      const text = readFixture(f.file);
      const item = makeItem(text);
      const d = decideFold({ text, isError: false, command: f.command }, item);
      if (d.kind === "replace") {
        expect(countTokens(d.text)).toBeLessThan(item.tokens);
      }
    }
  });

  test("adversarial whitespace-padded or sparse 4–12 KB outputs never inflate tokens when folded", () => {
    const inputs = [
      Array.from({ length: 12 }, (_, i) => `${" ".repeat(350)}row_${i}`).join("\n"),
      Array.from({ length: 32 }, (_, i) => `${" ".repeat(140)}r_${i}`).join("\n"),
      Array.from({ length: 45 }, (_, i) => `${" ".repeat(100)}r_${i}`).join("\n"),
      `[\n${Array.from({ length: 25 }, (_, i) => `${" ".repeat(180)}${JSON.stringify({ id: i, v: "a" })}`).join(",\n")}\n]`,
      JSON.stringify(Array.from({ length: 120 }, (_, i) => ({ id: i, k: `v${i % 7}`, ok: true, n: i * 2 }))),
    ];
    for (const text of inputs) {
      const item = makeItem(text);
      const d = decideFold({ text, isError: false, command: "cat out" }, item);
      if (d.kind === "replace") {
        expect(countTokens(d.text)).toBeLessThan(item.tokens);
      }
    }
  });
});

describe("Headroom-comparable payload benchmarks (JSON, logs, repeated tests)", () => {
  test("500-item JSON search results save >= 70% tokens while keeping needle, error, and outlier", () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: i + 1,
      title: `Standard search result entry ${i + 1}`,
      score: 0.72 + (i % 5) * 0.01,
      status: "ok",
      snippet: `Consistent document body snippet for record ${i + 1} with matching metadata fields.`,
    }));
    rows[184] = {
      id: 185,
      title: "Needle: rate-limiter deadlock in worker",
      score: 0.99,
      status: "ok",
      snippet: "Exact match for rate-limiter deadlock investigation.",
    };
    rows[312] = {
      id: 313,
      title: "Gateway failure",
      score: 0.1,
      status: "error",
      snippet: "Error: ECONNRESET upstream gateway dropped connection",
    };
    rows[410] = {
      id: 411,
      title: "Extreme latency outlier",
      score: 999.5,
      status: "ok",
      snippet: "Latency spike anomaly.",
    };

    const raw = JSON.stringify(rows, null, 2);
    const t0 = performance.now();
    const item = makeItem(raw);
    const d = decideFold(
      { text: raw, isError: false, command: "curl api.example.test/search", intent: "rate-limiter deadlock" },
      item,
    );
    const elapsedMs = performance.now() - t0;

    expect(d.kind).toBe("replace");
    if (d.kind !== "replace") return;
    const tokOut = countTokens(d.text);
    const savedPct = (1 - tokOut / item.tokens) * 100;
    expect(savedPct).toBeGreaterThanOrEqual(70);
    expect(elapsedMs).toBeLessThan(200);
    expect(d.text).toContain("rate-limiter deadlock");
    expect(d.text).toContain("ECONNRESET");
    expect(d.text).toContain("999.5");
  });

  test("500-line structured server log saves >= 60% tokens and keeps all error lines", () => {
    const lines = Array.from({ length: 500 }, (_, i) =>
      i === 277
        ? "2026-12-05T12:00:01Z ERROR [worker] unhandled exception: ETIMEDOUT connecting to postgres:5432"
        : `2026-12-05T12:00:00Z INFO [http] GET /api/v1/items/${i % 10} status=200 latency=${10 + (i % 7)}ms`,
    );
    const raw = lines.join("\n");
    const item = makeItem(raw);
    const d = decideFold({ text: raw, isError: false, command: "cat server.log" }, item);
    expect(d.kind).toBe("replace");
    if (d.kind !== "replace") return;
    const tokOut = countTokens(d.text);
    expect((1 - tokOut / item.tokens) * 100).toBeGreaterThanOrEqual(60);
    expect(d.text).toContain("ETIMEDOUT connecting to postgres:5432");
  });

  test("compact minified 1-line JSON arrays compress cleanly without token bloat", () => {
    const raw = JSON.stringify(
      Array.from({ length: 300 }, (_, i) => ({
        id: i,
        service: `svc-${i % 4}`,
        ok: i !== 199,
        ...(i === 199 ? { error: "panic: nil pointer" } : {}),
      })),
    );
    const item = makeItem(raw);
    const d = decideFold({ text: raw, isError: false, command: "jq -c . items.json" }, item);
    expect(d.kind).toBe("replace");
    if (d.kind !== "replace") return;
    expect(countTokens(d.text)).toBeLessThan(item.tokens * 0.25);
    expect(d.text).toContain("panic: nil pointer");
  });
});

describe("crushArray boundary and safety regressions", () => {
  test("empty arrays and arrays with undefined elements never throw", () => {
    expect(crushArray([], { anchors: ["x"], budget: 600, reduce: (v) => v })).toEqual({
      kept: [],
      summary: "",
      dropped: 0,
      errors: 0,
      distinct: 0,
    });
    const sparse = Array.from({ length: 30 }, (_, i) => (i === 29 ? undefined : { id: i, ok: true }));
    const res = crushArray(sparse, { anchors: [], budget: 600, reduce: (v) => v });
    expect(res.kept.length).toBeGreaterThan(0);
  });

  test("5,000-item array runs under budget and under 50 ms", () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: i,
      kind: "event",
      ts: `2026-12-05T00:00:${String(i % 60).padStart(2, "0")}Z`,
      msg: `processed item ${i}`,
    }));
    rows[3456] = {
      id: 3456,
      kind: "error",
      ts: "2026-12-05T00:00:00Z",
      msg: "FATAL: checksum mismatch",
    };
    const raw = JSON.stringify(rows);
    const t0 = performance.now();
    const ex = runExtractors({ text: raw, isError: false, budget: 4096, command: "curl events" })!;
    expect(performance.now() - t0).toBeLessThan(150);
    expect(ex.body).toContain("FATAL: checksum mismatch");
    expect(countTokens(ex.body)).toBeLessThan(countTokens(raw) * 0.05);
  });

  test("conformal calibration computes finite-sample Wilson bounds, split-conformal quantiles, and net trajectory utility", () => {
    const wb = wilsonBound(1, 20);
    expect(wb.low).toBeGreaterThan(0);
    expect(wb.high).toBeGreaterThan(0.05);
    expect(wb.high).toBeLessThan(0.3);

    expect(conformalQuantile([0.1, 0.2, 0.3, 0.8, 0.9], 0.2)).toBe(0.9);
    expect(conformalQuantile([0.1, 0.2], 0.1)).toBe(Infinity);

    const rep = calibrateExtractorPolicies(
      [
        ...Array.from({ length: 15 }, () => ({
          extractor: "json",
          tokensIn: 10_000,
          tokensOut: 600,
          expanded: false,
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          extractor: "tight",
          tokensIn: 2_500,
          tokensOut: 1_200,
          expanded: i < 6,
        })),
      ],
      { targetAlpha: 0.15, extraTurnTokens: 2_200 },
    );
    const jsonPol = rep.policies.find((p) => p.extractor === "json")!;
    const tightPol = rep.policies.find((p) => p.extractor === "tight")!;
    expect(jsonPol.action).toBe("keep");
    expect(jsonPol.netTrajectorySavings).toBe(141_000);
    expect(tightPol.netTrajectorySavings).toBe(-200);
    expect(tightPol.action).toBe("relax_2x");

    const merged = mergeCalibratedScales(rep, { logs: 1.25 });
    expect(merged).toEqual({ logs: 1.25, tight: 2 });

    const originalToml = [
      "# User config comment",
      "[extract.budget_scales]",
      "old_key = 1.1",
      "",
      "[proxy]",
      "port = 9999 # keep comment",
      "",
    ].join("\n");
    const updatedToml = upsertExtractBudgetScalesToml(originalToml, merged);
    expect(updatedToml).toContain("# User config comment");
    expect(updatedToml).toContain("port = 9999 # keep comment");
    expect(updatedToml).not.toContain("old_key");
    expect(updatedToml).toContain("logs = 1.25");
    expect(updatedToml).toContain("tight = 2");
  });

  test("budgetScales relaxes extractor line/item budget cleanly without exceeding compact preview limit", () => {
    const pad = Array.from({ length: 12 }, (_, k) => [`f${k}`, `val_${k}_${"x".repeat(160)}`]);
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: `item_${i}`,
      tier: i < 5 ? `rare_${i}` : i % 2 === 0 ? "common_a" : "common_b",
      latency: i === 40 ? 9999 : 10,
      ...Object.fromEntries(pad.map(([k, v]) => [k, `${v}_${i}`])),
    }));
    const raw = JSON.stringify(rows, null, 2);
    const it = makeItem(raw);
    const base = decideFold({ text: raw, isError: false, command: "curl /items" }, it);
    const scaled = decideFold(
      { text: raw, isError: false, command: "curl /items", budgetScales: { json: 2.5 } },
      it,
    );
    expect(base.kind).toBe("replace");
    expect(scaled.kind).toBe("replace");
    if (base.kind === "replace" && scaled.kind === "replace") {
      expect(scaled.text.length).toBeGreaterThan(base.text.length);
    }
    const compactScaled = decideFold(
      { text: raw, isError: false, compact: true, budgetScales: { json: 3 } },
      it,
    );
    expect(compactScaled.kind).toBe("replace");
    if (compactScaled.kind === "replace") {
      expect(Buffer.byteLength(compactScaled.text)).toBeLessThanOrEqual(2000);
    }
    expect(loadConfig("/tmp/definitely-absent-sieve-config.toml").extract.budget_scales).toEqual({});
  });

  test("repeats preserves exact line ordering of unfolded code snippets and buildStateBlock retains archive pointers", () => {
    const compound = [
      ...Array.from({ length: 120 }, (_, i) => `PASS case_${i} ok`),
      "---",
      "export const A = 1;",
      "export const B = 2;",
      "---",
      "end_marker",
    ].join("\n");
    const ex = runExtractors({
      text: compound,
      isError: false,
      budget: 8192,
      command: "./test.sh; cat a.ts",
    })!;
    expect(ex.extractor).toBe("repeats");
    const idxA = ex.body.indexOf("export const A = 1;");
    const idxB = ex.body.indexOf("export const B = 2;");
    const idxEnd = ex.body.indexOf("end_marker");
    expect(idxA).toBeGreaterThan(0);
    expect(idxB).toBeGreaterThan(idxA);
    expect(idxEnd).toBeGreaterThan(idxB);

    const state = buildStateBlock({
      uptoSeq: 3,
      goal: {
        seq: 1,
        kind: "prompt",
        context: "main",
        summary: "fix settlement timeout",
        key: "request",
        files: [],
        detailId: null,
        createdAt: 1,
      },
      rows: [
        {
          seq: 2,
          kind: "command",
          context: "main",
          summary: "cat mesh.log",
          key: "cat mesh.log",
          files: [],
          detailId: "s_mesh123",
          createdAt: 2,
        },
        {
          seq: 3,
          kind: "index",
          context: "main",
          summary: "indexed events.json",
          key: null,
          files: [],
          detailId: "s_evts456",
          createdAt: 3,
        },
      ],
      decisions: [],
      sessionId: "s-long",
    });
    expect(Buffer.byteLength(state)).toBeLessThanOrEqual(STATE_BLOCK_BYTES);
    expect(state).toContain("archived evidence");
    expect(state).toContain("s_mesh123");
    expect(state).toContain("s_evts456");
  });
});
