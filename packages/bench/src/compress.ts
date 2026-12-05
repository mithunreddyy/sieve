import { performance } from "node:perf_hooks";
import {
  archiveId,
  compressCode,
  countLines,
  countTokens,
  decideFold,
  decideRead,
  TOKENIZER,
} from "@sieve/core";
import { type Archiver, type ProxyLimits, transformAnthropic } from "../../proxy/src/index.ts";

export interface CompressBenchRow {
  surface:
    | "tool-json"
    | "tool-table"
    | "logs-ndjson"
    | "logs-stack"
    | "rag-prose"
    | "code-file"
    | "proxy-history";
  name: string;
  tokensIn: number;
  tokensOut: number;
  savedPct: number;
  factsKept: boolean;
  missing: string[];
  ms: number;
  note?: string;
}

function foldItem(
  text: string,
  opts: { command?: string; toolName?: string; intent?: string } = {},
): { tokensIn: number; tokensOut: number; out: string; extractor: string; ms: number } {
  const t0 = performance.now();
  const tokensIn = countTokens(text);
  const item = {
    id: archiveId(text),
    bytes: Buffer.byteLength(text),
    tokens: tokensIn,
    tokenizer: TOKENIZER,
    lines: countLines(text),
    isNew: true,
  };
  const d = decideFold({ text, isError: false, ...opts }, item);
  const out = d.kind === "replace" ? d.text : text;
  const ms = Number((performance.now() - t0).toFixed(2));
  return {
    tokensIn,
    tokensOut: countTokens(out),
    out,
    extractor: d.kind === "replace" ? d.extractor : "pass",
    ms,
  };
}

function proxyArchiver(): Archiver {
  return {
    archive: (t) => archiveId(t),
    receipt(text, meta) {
      const item = {
        id: archiveId(text),
        bytes: Buffer.byteLength(text),
        tokens: countTokens(text),
        tokenizer: TOKENIZER,
        lines: countLines(text),
        isNew: true,
      };
      const d = decideFold({ text, isError: false, ...meta }, item);
      return d.kind === "replace" ? { id: item.id, text: d.text } : null;
    },
  };
}

function benchToolJson(): CompressBenchRow {
  const rows = Array.from({ length: 400 }, (_, i) => {
    const base: Record<string, unknown> = {
      id: `evt_${i}`,
      service: i === 240 ? "billing-deadlock-service" : `svc-${i % 4}`,
      status: i === 240 ? "failed" : i === 180 ? "degraded" : "ok",
      latency_ms: i === 120 ? 18500 : 12 + (i % 9),
      region: i % 2 === 0 ? "us-east-1" : "eu-west-1",
    };
    if (i === 310) base.rare_schema_extension = "kcenter_unique_variant";
    return base;
  });
  const r = foldItem(JSON.stringify(rows, null, 2), { intent: "billing-deadlock-service" });
  const must = ["billing-deadlock-service", "degraded", "18500", "kcenter_unique_variant"];
  const missing = must.filter((m) => !r.out.includes(m));
  return {
    surface: "tool-json",
    name: "400-row JSON telemetry (crush + changepoints + k-center)",
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    savedPct: Math.round((1 - r.tokensOut / r.tokensIn) * 100),
    factsKept: missing.length === 0,
    missing,
    ms: r.ms,
    note: r.extractor,
  };
}

function benchCsvTable(): CompressBenchRow {
  const header = "timestamp,host,status,p99_ms,err_rate,note";
  const rows = Array.from({ length: 260 }, (_, i) => {
    if (i === 190) return `2026-12-05T12:03:${i % 60},db-primary,500,14200,0.92,FATAL pool exhausted`;
    return `2026-12-05T12:00:${String(i % 60).padStart(2, "0")},api-${i % 5},200,${18 + (i % 7)},0.00,healthy`;
  });
  const r = foldItem([header, ...rows].join("\n"), { intent: "db-primary p99_ms" });
  const must = ["timestamp,host,status", "FATAL pool exhausted", "14200", "db-primary"];
  const missing = must.filter((m) => !r.out.includes(m));
  return {
    surface: "tool-table",
    name: "260-row CSV latency table",
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    savedPct: Math.round((1 - r.tokensOut / r.tokensIn) * 100),
    factsKept: missing.length === 0,
    missing,
    ms: r.ms,
    note: r.extractor,
  };
}

function benchLogsNdjson(): CompressBenchRow {
  const lines = Array.from({ length: 320 }, (_, i) =>
    JSON.stringify({
      time: `2026-12-05T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      level: i === 277 ? "error" : "info",
      msg:
        i === 277
          ? "payment capture rejected by upstream gateway code=402"
          : `worker heartbeat ack queue shard=${i % 4} ok`,
      req: `req_${i}`,
    }),
  );
  const r = foldItem(lines.join("\n"));
  const must = ["payment capture rejected by upstream gateway code=402"];
  const missing = must.filter((m) => !r.out.includes(m));
  return {
    surface: "logs-ndjson",
    name: "320-line NDJSON service log",
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    savedPct: Math.round((1 - r.tokensOut / r.tokensIn) * 100),
    factsKept: missing.length === 0,
    missing,
    ms: r.ms,
    note: r.extractor,
  };
}

function benchLogsStacks(): CompressBenchRow {
  const blocks = Array.from({ length: 50 }, (_, i) =>
    [
      `2026-12-05T11:00:${String(i % 60).padStart(2, "0")}Z ERROR upstream socket reset req=${1000 + i}`,
      "    at Socket.emit (node:events:518:28)",
      "    at TLSWrap.onStreamRead (node:internal/stream_base_commons:217:20)",
      "    at Pool.acquire (src/db/pool.ts:88:13)",
      "    at Handler.exec (src/api/orders.ts:41:9)",
    ].join("\n"),
  );
  const r = foldItem(blocks.join("\n"));
  const must = ["Pool.acquire (src/db/pool.ts:88:13)", "same stack trace as"];
  const missing = must.filter((m) => !r.out.includes(m));
  return {
    surface: "logs-stack",
    name: "50 repeated multi-line stack traces (250 lines)",
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    savedPct: Math.round((1 - r.tokensOut / r.tokensIn) * 100),
    factsKept: missing.length === 0,
    missing,
    ms: r.ms,
    note: r.extractor,
  };
}

function benchRagProse(): CompressBenchRow {
  const chunks = Array.from({ length: 32 }, (_, i) => {
    if (i === 18) {
      return [
        "[Chunk 19]",
        "### Circuit Breaker Backoff",
        "When downstream returns HTTP 503 three times in 10s, open circuit for cooldown_ms=15000.",
      ].join("\n");
    }
    if (i >= 1 && i <= 10) {
      return [
        `[Chunk ${i + 1}]`,
        "Copyright 2026 Example Corp. All rights reserved. Subscribe to newsletter.",
        "This boilerplate deployment overview covers general container readiness probes across staging environments.",
      ].join("\n");
    }
    if (i >= 11 && i <= 17) {
      return [
        `[Chunk ${i + 1}]`,
        `### Rate Limiting Variant ${i}`,
        `The edge router applies token bucket throttling keyed by tenant identifier and tracks window counters in Redis slot ${i} across regional gateways with standard audit logging.`,
      ].join("\n");
    }
    return [
      `[Chunk ${i + 1}]`,
      `### Operations Appendix ${i + 1}`,
      `Routine runbook note ${i + 1} covering dashboard retention, log shipping intervals, and TLS certificate renewal timers.`,
    ].join("\n");
  });
  const r = foldItem(chunks.join("\n\n"), { intent: "circuit breaker cooldown_ms 503" });
  const must = ["cooldown_ms=15000", "duplicate chunk or paragraph"];
  const missing = must.filter((m) => !r.out.includes(m));
  return {
    surface: "rag-prose",
    name: "32-chunk RAG context (MMR diversity + dedup)",
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    savedPct: Math.round((1 - r.tokensOut / r.tokensIn) * 100),
    factsKept: missing.length === 0,
    missing,
    ms: r.ms,
    note: r.extractor,
  };
}

function benchCodeFile(): CompressBenchRow {
  const code = [
    'import { Pool } from "./pool.ts";',
    "export interface RetryConfig { maxAttempts: number; baseMs: number; }",
    ...Array.from({ length: 22 }, (_, i) =>
      [
        `export function processJob${i}(id: string, attempt: number): boolean {`,
        ...Array.from({ length: 14 }, (_, k) => `  const v_${i}_${k} = attempt * ${k + 1} + id.length;`),
        i === 13 ? "  // needle: idempotency_lock_fence_token" : `  const ok = v_${i}_0 > 0;`,
        i === 13 ? "  return v_13_0 > 2 && attempt < 5;" : "  return ok;",
        "}",
      ].join("\n"),
    ),
  ].join("\n");

  const t0 = performance.now();
  const tokensIn = countTokens(code);
  const dec = decideRead({
    path: "src/worker.ts",
    text: code,
    state: { size: Buffer.byteLength(code), mtimeMs: 1, contentId: "s_worker" },
    tokens: tokensIn,
    last: null,
    lastText: null,
    symbols: null,
    intent: "idempotency_lock_fence_token",
    outlineAboveBytes: 8192,
    again: "read full",
    rangeHint: (a, b) => `lines ${a}-${b}`,
  });
  const skeleton = compressCode(code, { intent: "idempotency_lock_fence_token", budget: 8192 });
  const out = dec.kind === "outline" ? dec.message : (skeleton?.body ?? code);
  const ms = Number((performance.now() - t0).toFixed(2));
  const tokensOut = countTokens(out);
  const must = [
    "export interface RetryConfig",
    "idempotency_lock_fence_token",
    "export function processJob0",
  ];
  const missing = must.filter((m) => !out.includes(m));
  return {
    surface: "code-file",
    name: "Large TS worker module (structural code read)",
    tokensIn,
    tokensOut,
    savedPct: Math.round((1 - tokensOut / tokensIn) * 100),
    factsKept: missing.length === 0,
    missing,
    ms,
    note: dec.kind,
  };
}

function benchProxyHistory(): CompressBenchRow & { prefixStable: boolean } {
  const lim: ProxyLimits = {
    trimDescriptionBytes: 1500,
    foldResultBytes: 4096,
    archiveAt: 0.25,
    archiveStep: 4,
    keepRecentMessages: 4,
    addCacheMarks: true,
    foldHistory: true,
    trimTools: true,
    terse: true,
  };
  const shared = Array.from(
    { length: 18 },
    (_, k) => `shared_module_line_${k}: status=READY weight=${k}`,
  ).join("\n");
  const messages: unknown[] = [];
  for (let i = 0; i < 38; i++) {
    messages.push({ role: "user", content: `step ${i}` });
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `c${i}`, name: "Read", input: { path: `src/m${i}.ts` } }],
    });
    // ~2.8 KB unique module per turn -> crosses 128k * 0.25 * 0.65 tiered compaction threshold while staying prefix-aligned
    const unique = [
      `import { x } from "./dep${i}";`,
      ...Array.from({ length: 3 }, (_, fn) =>
        [
          `export function mod_${i}_${fn}(v: number): number {`,
          ...Array.from({ length: 20 }, (_, k) => `  const a_${i}_${fn}_${k} = v + ${k} + ${fn};`),
          `  return a_${i}_${fn}_0 + a_${i}_${fn}_19;`,
          "}",
        ].join("\n"),
      ),
    ].join("\n");
    const content = i < 2 ? `${shared}\n${unique}` : unique;
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `c${i}`, content }],
    });
  }
  const ragDoc = Array.from(
    { length: 75 },
    (_, i) =>
      `## Node ${i}\nStandard healthcheck endpoint documentation for cluster worker ${i} across staging.\n`,
  ).join("\n");
  messages.push({ role: "assistant", content: [{ type: "text", text: "checked" }] });
  messages.push({
    role: "user",
    content: `<document>\n${ragDoc}\n## SLA\nmax_retries=7 on 503.\n</document>\n\nWhat is max_retries?`,
  });

  const turnN = {
    model: "llama3.1:8b",
    system: "System prompt",
    tools: [
      {
        name: "search_docs",
        description: "Search internal engineering documentation cleanly. ".repeat(60),
        input_schema: { type: "object", properties: { q: { type: "string" } } },
      },
    ],
    messages,
  };
  const turnN1 = {
    ...turnN,
    messages: [
      ...turnN.messages,
      { role: "assistant", content: [{ type: "text", text: "7" }] },
      { role: "user", content: "thanks" },
    ],
  };

  const t0 = performance.now();
  const a = proxyArchiver();
  const rN = transformAnthropic(turnN, lim, a);
  const rN1 = transformAnthropic(turnN1, lim, a);
  const ms = Number((performance.now() - t0).toFixed(2));
  const tokensIn = countTokens(JSON.stringify(turnN));
  const tokensOut = countTokens(JSON.stringify(rN.body));

  // Verify system, trimmed tools, and prefix history before turn N's moving cache mark (length - 2) stay byte-identical.
  const prefixCount = rN.body.messages.length - 2;
  const pN = JSON.stringify(rN.body.messages.slice(0, prefixCount));
  const pN1 = JSON.stringify(rN1.body.messages.slice(0, prefixCount));
  const prefixStable =
    JSON.stringify(rN.body.system) === JSON.stringify(rN1.body.system) &&
    JSON.stringify(rN.body.tools) === JSON.stringify(rN1.body.tools) &&
    pN === pN1;

  const finalUser = String(rN.body.messages.at(-1).content);
  const must = ["max_retries=7", "What is max_retries?", '<document compressed="true">'];
  const missing = must.filter((m) => !finalUser.includes(m));
  if (!prefixStable) missing.push("prefix_mutated_across_turns");

  return {
    surface: "proxy-history",
    name: "38-turn Anthropic proxy (dedup + compact + <document> + cache)",
    tokensIn,
    tokensOut,
    savedPct: Math.round((1 - tokensOut / tokensIn) * 100),
    factsKept: missing.length === 0 && prefixStable,
    missing,
    ms,
    prefixStable,
    note: `folded=${rN.stats.folded} deduped=${rN.stats.deduped}`,
  };
}

export function runCompressBench(): {
  rows: CompressBenchRow[];
  totalIn: number;
  totalOut: number;
  totalSavedPct: number;
  passed: boolean;
} {
  const rows: CompressBenchRow[] = [
    benchToolJson(),
    benchCsvTable(),
    benchLogsNdjson(),
    benchLogsStacks(),
    benchRagProse(),
    benchCodeFile(),
    benchProxyHistory(),
  ];
  const totalIn = rows.reduce((n, r) => n + r.tokensIn, 0);
  const totalOut = rows.reduce((n, r) => n + r.tokensOut, 0);
  const totalSavedPct = Math.round((1 - totalOut / totalIn) * 100);
  const passed = rows.every((r) => r.factsKept && r.savedPct >= 50) && totalSavedPct >= 65;
  return { rows, totalIn, totalOut, totalSavedPct, passed };
}
