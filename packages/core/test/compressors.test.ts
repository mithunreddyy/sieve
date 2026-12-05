import { describe, expect, test } from "bun:test";
import { crushArray } from "../src/extract/crush.ts";
import {
  archiveId,
  compressCode,
  countLines,
  countTokens,
  decideFold,
  decideRead,
  initOutlines,
  outline,
  runExtractors,
  TOKENIZER,
} from "../src/index.ts";

function fold(text: string, opts: { command?: string; intent?: string; toolName?: string } = {}) {
  const item = {
    id: archiveId(text),
    bytes: Buffer.byteLength(text),
    tokens: countTokens(text),
    tokenizer: TOKENIZER,
    lines: countLines(text),
    isNew: true,
  };
  return { item, decision: decideFold({ text, isError: false, ...opts }, item) };
}

describe("1. Tool outputs: lossless JSON tabular encoding & change-points", () => {
  test("uniform flat JSON array fits losslessly via schema compaction and saves >= 50% tokens", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: i + 1,
      service: `worker-${i % 4}`,
      region: i % 2 === 0 ? "us-east-1" : "eu-west-1",
      latency_ms: 15 + (i % 9),
      healthy: true,
    }));
    const raw = JSON.stringify(rows, null, 2);
    const { item, decision } = fold(raw, { command: "curl metrics.internal/nodes" });
    expect(decision.kind).toBe("replace");
    if (decision.kind !== "replace") return;
    expect(decision.extractor).toBe("json");
    expect(decision.text).toContain("schema (60 rows)");
    expect(decision.text).toContain("lossless tabular encoding");
    // All 60 rows survived losslessly
    expect(decision.text).toContain("[1,");
    expect(decision.text).toContain("[60,");
    expect(countTokens(decision.text)).toBeLessThan(item.tokens * 0.5);
  });

  test("crushArray detects sequential status transitions and numeric step jumps", () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({
      seq: i,
      status: i >= 35 && i < 40 ? "degraded" : "healthy",
      rps: i >= 60 ? 5000 + i : 100 + (i % 3),
    }));
    const r = crushArray(rows, { anchors: [], budget: 2048, reduce: (v) => v });
    expect(r.kept.some((k) => k.index === 35 && k.why.includes("changepoint"))).toBe(true);
    expect(r.kept.some((k) => k.index === 60 && k.why.includes("changepoint"))).toBe(true);
  });

  test("CSV/TSV tables compress by >= 70% tokens while preserving header, error, outlier, and intent", () => {
    const header = "id,service,status,latency_ms,note";
    const rows = Array.from({ length: 250 }, (_, i) => {
      if (i === 99) return `${i},checkout,500,820,ERROR upstream timeout`;
      if (i === 177) return `${i},billing-ledger,200,9400,normal`;
      return `${i},edge-proxy,200,${12 + (i % 5)},ok`;
    });
    const csv = [header, ...rows].join("\n");
    const { item, decision } = fold(csv, { command: "psql -c 'copy ...'", intent: "billing-ledger" });
    expect(decision.kind).toBe("replace");
    if (decision.kind !== "replace") return;
    expect(decision.extractor).toBe("table");
    expect(decision.text).toContain(header);
    expect(decision.text).toContain("ERROR upstream timeout");
    expect(decision.text).toContain("billing-ledger");
    expect(decision.text).toContain("9400");
    expect(countTokens(decision.text)).toBeLessThan(item.tokens * 0.3);
  });
});

describe("2. Logs: NDJSON clustering & repeated stack-trace deduplication", () => {
  test("NDJSON logs with multi-word messages cluster cleanly and save >= 75% tokens", () => {
    const lines = Array.from({ length: 240 }, (_, i) =>
      JSON.stringify({
        ts: `2026-12-05T12:00:${String(i % 60).padStart(2, "0")}Z`,
        level: i === 133 ? "error" : "info",
        msg: i === 133 ? "failed to commit transaction on shard 4" : `processed webhook event ${i}`,
        ms: 10 + (i % 8),
      }),
    );
    const raw = lines.join("\n");
    const { item, decision } = fold(raw, { command: "cat app.jsonl" });
    expect(decision.kind).toBe("replace");
    if (decision.kind !== "replace") return;
    expect(decision.extractor).toBe("logs");
    expect(decision.text).toContain("failed to commit transaction on shard 4");
    expect(countTokens(decision.text)).toBeLessThan(item.tokens * 0.25);
  });

  test("repeated multi-line stack traces collapse after the first verbatim trace", () => {
    const trace = [
      "    at DatabasePool.connect (src/db/pool.ts:42:11)",
      "    at OrderService.save (src/orders/service.ts:118:9)",
      "    at CheckoutHandler.post (src/api/checkout.ts:55:21)",
      "    at Router.dispatch (src/http/router.ts:210:5)",
    ];
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) {
      lines.push(`2026-12-05T12:00:00Z ERROR [worker] request ${i} failed: ECONNREFUSED`);
      lines.push(...trace);
    }
    const raw = lines.join("\n");
    const ex = runExtractors({ text: raw, isError: false, budget: 16 * 1024, command: "cat err.log" })!;
    expect(ex.extractor).toBe("logs");
    expect(ex.body).toContain("at DatabasePool.connect (src/db/pool.ts:42:11)");
    expect(ex.body).toContain("same stack trace as");
    expect(countTokens(ex.body)).toBeLessThan(countTokens(raw) * 0.4);
  });
});

describe("3. RAG chunks & Markdown/prose compression", () => {
  test("RAG chunks deduplicate near-duplicates and rank query-relevant chunks within budget", () => {
    const chunks = Array.from({ length: 28 }, (_, i) => {
      if (i === 9) {
        return [
          `[Chunk ${i + 1}]`,
          "### Token Bucket Rate Limiter",
          "The gateway enforces a 1200 req/min sliding token bucket keyed by tenant_id.",
          "When exhausted, Redis returns retry_after_ms=450 and HTTP 429.",
        ].join("\n");
      }
      if (i >= 2 && i <= 11) {
        return [
          `[Chunk ${i + 1}]`,
          "Copyright 2026 Example Corp. All rights reserved. Subscribe to newsletter.",
          "This boilerplate deployment overview explains general container health checks and readiness probes for standard web services across staging environments.",
        ].join("\n");
      }
      return [
        `[Chunk ${i + 1}]`,
        `### Service Section ${i + 1}`,
        `General background note ${i + 1} covering routine monitoring dashboards, static asset caching policies, and scheduled log rotation windows across regional clusters.`,
      ].join("\n");
    });
    const raw = chunks.join("\n\n");
    const { item, decision } = fold(raw, { intent: "token bucket retry_after_ms 429" });
    expect(decision.kind).toBe("replace");
    if (decision.kind !== "replace") return;
    expect(decision.extractor).toBe("prose");
    expect(decision.text).toContain("retry_after_ms=450");
    expect(decision.text).toContain("duplicate chunk or paragraph");
    expect(countTokens(decision.text)).toBeLessThan(item.tokens * 0.65);
  });
});

describe("4. Files & code skeleton compression", () => {
  const tsCode = [
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "export interface Config { port: number; host: string; }",
    ...Array.from({ length: 14 }, (_, fnIdx) =>
      [
        `export function computeWidget${fnIdx}(input: number): number {`,
        ...Array.from({ length: 15 }, (_, k) => `  const step_${k} = (input + ${k}) * ${fnIdx + 1};`),
        fnIdx === 9 ? "  // needle: special_deadlock_guard_token" : `  const sum = step_0 + step_14;`,
        "  return sum;",
        "}",
      ].join("\n"),
    ),
  ].join("\n");

  test("compressCode collapses long non-matching bodies while keeping signatures, imports, types, and intent body", () => {
    const res = compressCode(tsCode, { intent: "special_deadlock_guard_token", budget: 16 * 1024 });
    expect(res).not.toBeNull();
    expect(res!.collapsedBlocks).toBe(13);
    expect(res!.body).toContain('import { readFileSync } from "node:fs";');
    expect(res!.body).toContain("export interface Config");
    expect(res!.body).toContain("export function computeWidget0(input: number): number");
    expect(res!.body).toContain("special_deadlock_guard_token");
    expect(res!.body).toContain("/* … ");
    expect(countTokens(res!.body)).toBeLessThan(countTokens(tsCode) * 0.4);
  });

  test("code extractor runs through decideFold on cat/Read code outputs", () => {
    const { item, decision } = fold(tsCode, {
      command: "cat src/widgets.ts",
      intent: "special_deadlock_guard_token",
    });
    expect(decision.kind).toBe("replace");
    if (decision.kind !== "replace") return;
    expect(decision.extractor).toBe("code");
    expect(decision.text).toContain("special_deadlock_guard_token");
    expect(countTokens(decision.text)).toBeLessThan(item.tokens * 0.5);
  });

  test("smartread uses structural extractors for large non-outlined CSV files instead of head/tail", () => {
    const csv = [
      "id,env,status,ms",
      ...Array.from({ length: 800 }, (_, i) => `${i},prod,${i === 400 ? 503 : 200},${10 + (i % 5)}`),
    ].join("\n");
    const d = decideRead({
      path: "metrics.csv",
      text: csv,
      state: {
        size: Buffer.byteLength(csv),
        mtimeMs: 1,
        contentId: "s_x",
      },
      tokens: countTokens(csv),
      last: null,
      lastText: null,
      symbols: null,
      outlineAboveBytes: 4096,
      again: "read again",
      rangeHint: (a, b) => `Read ${a}-${b}`,
    });
    expect(d.kind).toBe("outline");
    if (d.kind !== "outline") return;
    expect(d.message).toContain("summary (table):");
    expect(d.message).toContain("503");
  });
});

describe("5. Algorithmic upgrades: k-center JSON diversity & Submodular MMR RAG ranking", () => {
  test("crushArray k-center diversity surfaces structurally distinct clusters beyond head/tail", () => {
    const items = Array.from({ length: 100 }, (_, i) => {
      if (i === 52) return { id: i, kind: "schema_b", nested: { tags: ["a", "b"] }, flag: true };
      if (i === 67) return { id: i, kind: "schema_c", metrics: { p99: 1400, err: 0 } };
      return { id: i, kind: "standard", ok: true, latency: 10 + (i % 3) };
    });
    const r = crushArray(items, {
      anchors: [],
      budget: 8192,
      reduce: (x) => x,
    });
    const hasDiverse = r.kept.some((k) => k.why.includes("diverse") || k.why.includes("outlier"));
    expect(hasDiverse).toBe(true);
    expect(r.kept.some((k) => k.index === 52)).toBe(true);
    expect(r.kept.some((k) => k.index === 67)).toBe(true);
  });

  test("prose MMR penalizes redundant overlapping chunks so distinct query aspects fit tight budget", () => {
    const redundant = Array.from(
      { length: 4 },
      (_, i) =>
        `## Redundant Copy ${i}\nToken bucket throttling rejects bursts over 1200 requests per minute on gateway node ${i} using shared Redis leaky bucket counters and strict tenant quota keys.`,
    );
    const secondAspect =
      "## TLS Recovery\nWhen downstream mTLS handshakes time out under load, rotate the expired gateway certificate bundle and drain idle pooled connections immediately.";
    const filler = Array.from(
      { length: 18 },
      (_, i) =>
        `## Appendix ${i}\nGeneral deployment checklist item ${i} covering static asset caching, health endpoint polling intervals, and log archival rotation.`,
    );
    const raw = [...redundant, secondAspect, ...filler].join("\n\n");
    const ex = runExtractors({
      text: raw,
      isError: false,
      budget: 1400,
      intent: "gateway token bucket throttling mTLS certificate",
    });
    expect(ex?.extractor).toBe("prose");
    expect(ex!.body).toContain("rotate the expired gateway certificate bundle");
  });

  test("smartread appends 1-hop referenced helper types/functions used by the matched symbol", async () => {
    await initOutlines();
    const padding = Array.from(
      { length: 220 },
      (_, i) => `export function fillerFn${i}(n: number): number { return n + ${i}; }`,
    ).join("\n");
    const src = [
      "export interface RateLimitPolicy {",
      "  maxBurst: number;",
      "  cooldownMs: number;",
      "}",
      "export function validateBurst(count: number, p: RateLimitPolicy): boolean {",
      "  return count <= p.maxBurst;",
      "}",
      "export function enforceTenantQuota(tenantCount: number, policy: RateLimitPolicy): boolean {",
      "  if (!validateBurst(tenantCount, policy)) return false;",
      "  return tenantCount >= 0;",
      "}",
      padding,
    ].join("\n");
    const symbols = outline("quota.ts", src);
    const d = decideRead({
      path: "src/quota.ts",
      text: src,
      state: { size: Buffer.byteLength(src), mtimeMs: 1, contentId: "s_quota" },
      tokens: countTokens(src),
      last: null,
      lastText: null,
      symbols,
      intent: "enforceTenantQuota",
      outlineAboveBytes: 4096,
      again: "read again",
      rangeHint: (a, b) => `Read ${a}-${b}`,
    });
    expect(d.kind).toBe("outline");
    if (d.kind !== "outline") return;
    expect(d.message).toContain("lines matching your request");
    expect(d.message).toContain("referenced definitions used in your request:");
    expect(d.message).toContain("interface RateLimitPolicy");
    expect(d.message).toContain("function validateBurst");
  });

  test("logs deduplicate stack traces with varying hex/UUID runtime pointers and report latency percentiles", () => {
    const blocks = Array.from({ length: 40 }, (_, i) =>
      [
        `2026-12-05T12:00:${String(i % 60).padStart(2, "0")}Z INFO api ok req=r_${i} duration_ms=${10 + ((i * 7) % 190)}`,
        `2026-12-05T12:00:${String(i % 60).padStart(2, "0")}Z ERROR timeout req=req_${i}`,
        `    at Pool.exec (src/db.ts:12:3) ptr=0x7fff${(1000 + i).toString(16)}`,
        `    at Handler.run (src/api.ts:44:7) trace=${(10000000 + i).toString(16)}`,
        "    at Router.dispatch (src/router.ts:88:11)",
      ].join("\n"),
    );
    const raw = blocks.join("\n");
    const ex = runExtractors({ text: raw, isError: false, budget: 8192 });
    expect(ex?.extractor).toBe("logs");
    expect(ex!.body).toContain("[same stack trace as L3–L5 (3 frames)]");
    expect(ex!.body).toContain("metrics: duration_ms: min=");
    expect(ex!.body).toContain("p95=");
  });

  test("decideFold BPE-Pareto guard skips a marginal extractor that does not reduce tokens", () => {
    // Low-entropy 4.5 KB prose with no repeating clusters passes cleanly if replacement inflates tokens.
    const raw = Array.from({ length: 65 }, (_, i) => `Sentence ${i}: steady short note.`).join("\n");
    const item = {
      id: archiveId(raw),
      bytes: Buffer.byteLength(raw),
      tokens: countTokens(raw),
      tokenizer: TOKENIZER,
      lines: countLines(raw),
      isNew: true,
    };
    const dec = decideFold({ text: raw, isError: false }, item);
    if (dec.kind === "replace") {
      expect(countTokens(dec.text)).toBeLessThan(item.tokens);
    }
  });
});
