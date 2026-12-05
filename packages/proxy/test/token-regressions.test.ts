import { describe, expect, test } from "bun:test";
import { archiveId, countLines, countTokens, decideFold, TOKENIZER } from "@sieve/core";
import {
  type Archiver,
  cacheBreakEven,
  type ProxyLimits,
  transformAnthropic,
  transformGemini,
  transformOpenAI,
  trimDescription,
} from "../src/index.ts";

function realArchiver(): Archiver {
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

const baseLim: ProxyLimits = {
  trimDescriptionBytes: 1500,
  foldResultBytes: 4096,
  archiveAt: 0.6,
  archiveStep: 4,
  keepRecentMessages: 4,
  addCacheMarks: true,
  foldHistory: true,
  trimTools: true,
  terse: true,
};

describe("proxy token-cost regressions", () => {
  test("archiveOld never expands sparse/low-token 400-char results", () => {
    const sparse420 = `${" ".repeat(380)}ok: done (exit 0) final result value=42`;
    const body = {
      model: "claude-sonnet-4",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: sparse420 }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "x ".repeat(25_000) }] },
        { role: "assistant", content: [{ type: "text", text: "mid1" }] },
        { role: "user", content: "u1" },
        { role: "assistant", content: [{ type: "text", text: "mid2" }] },
        { role: "user", content: "u2" },
        { role: "assistant", content: [{ type: "text", text: "mid3" }] },
        { role: "user", content: "u3" },
      ],
    };
    const r = transformAnthropic(body, { ...baseLim, archiveAt: 0.05 }, realArchiver());
    const slot0 = r.body.messages[2].content[0].content as string;
    expect(countTokens(slot0)).toBeLessThanOrEqual(countTokens(sparse420));
    expect(slot0).toBe(sparse420);
  });

  test("trimDescription near the 1,500 B threshold never increases token count", () => {
    for (const len of [1505, 1550, 1650, 3000]) {
      const desc = `${"Check status of service endpoints and report latency. ".repeat(60)}`.slice(0, len);
      const out = trimDescription(desc, 1500, "check_service_health");
      expect(countTokens(out)).toBeLessThanOrEqual(countTokens(desc));
    }
  });

  test("KV-cache prefix stability: system, tools, and folded history stay byte-identical across turns", () => {
    const makeBody = (turns: number) => {
      const messages: unknown[] = [];
      for (let i = 0; i < turns; i++) {
        messages.push({ role: "user", content: `run check ${i}` });
        messages.push({
          role: "assistant",
          content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: `test ${i}` } }],
        });
        const log = Array.from({ length: 180 }, (_, k) => `PASS case ${k} step ${i} ok`).join("\n");
        messages.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `t${i}`, content: log }],
        });
      }
      messages.push({ role: "assistant", content: [{ type: "text", text: "summary" }] });
      messages.push({ role: "user", content: "next" });
      return {
        model: "claude-sonnet-4",
        system: [{ type: "text", text: "System prompt.", cache_control: { type: "ephemeral" } }],
        tools: [
          { name: "Bash", description: "Execute command. ".repeat(140), input_schema: { type: "object" } },
        ],
        messages,
      };
    };

    const a = transformAnthropic(makeBody(3), baseLim, realArchiver());
    const b = transformAnthropic(makeBody(4), baseLim, realArchiver());
    expect(JSON.stringify(b.body.system)).toBe(JSON.stringify(a.body.system));
    expect(JSON.stringify(b.body.tools)).toBe(JSON.stringify(a.body.tools));
    const sharedPrefixLen = a.body.messages.length - 2;
    expect(JSON.stringify(b.body.messages.slice(0, sharedPrefixLen))).toBe(
      JSON.stringify(a.body.messages.slice(0, sharedPrefixLen)),
    );
  });

  test("multi-turn OpenAI & Anthropic payloads achieve >= 70% token reduction with folding + schema trim", () => {
    const bigJson = JSON.stringify(
      Array.from({ length: 200 }, (_, i) => ({
        id: i,
        route: `/api/v1/resource/${i}`,
        status: i === 123 ? 500 : 200,
        ...(i === 123 ? { error: "database timeout" } : {}),
        detail: "normal response payload for integration test",
      })),
      null,
      2,
    );
    const oai = {
      model: "gpt-4o",
      tools: [
        {
          type: "function",
          function: {
            name: "fetch_logs",
            description: "Fetch logs. ".repeat(300),
            parameters: { type: "object" },
          },
        },
      ],
      messages: [
        { role: "user", content: "find failures" },
        {
          role: "assistant",
          tool_calls: [{ id: "c1", function: { name: "fetch_logs", arguments: '{"command":"curl logs"}' } }],
        },
        { role: "tool", tool_call_id: "c1", content: bigJson },
      ],
    };
    const res = transformOpenAI(oai, baseLim, realArchiver());
    const tokBefore = countTokens(JSON.stringify(oai));
    const tokAfter = countTokens(JSON.stringify(res.body));
    expect(tokAfter).toBeLessThan(tokBefore * 0.3);
    expect(res.body.messages[2].content).toContain("database timeout");
  });

  test("5. Conversation history: cross-message block dedup collapses repeated medium blocks without breaking prefix", () => {
    const sharedLines = Array.from(
      { length: 22 },
      (_, i) => `  dependency @acme/pkg-${i}@2.${i}.0 resolved cleanly from mirror`,
    ).join("\n");
    const firstOut = `run 1:\n${sharedLines}\nend 1`;
    const secondOut = `run 2:\n${sharedLines}\nend 2`;
    expect(Buffer.byteLength(firstOut)).toBeLessThan(4096); // below foldResultBytes

    const body = {
      model: "claude-sonnet-4",
      messages: [
        { role: "user", content: "check deps" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls1" } }],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: firstOut }] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "ls2" } }],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: secondOut }] },
      ],
    };
    const r = transformAnthropic(body, baseLim, realArchiver());
    expect(r.stats.deduped).toBe(1);
    expect(r.body.messages[2].content[0].content).toBe(firstOut); // earlier message untouched
    expect(r.body.messages[4].content[0].content).toContain("identical to lines");
    expect(countTokens(JSON.stringify(r.body))).toBeLessThan(countTokens(JSON.stringify(body)));
  });

  test("5. Conversation history: progressive tiered compaction folds older medium results in step batches", () => {
    const makeBody = (turns: number) => {
      const messages: unknown[] = [];
      for (let i = 0; i < turns; i++) {
        messages.push({ role: "user", content: `turn ${i}` });
        messages.push({
          role: "assistant",
          content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { path: `f${i}.ts` } }],
        });
        // ~3.2 KB code file per turn (under 4 KB foldResultBytes, above 1.5 KB tiered compaction threshold)
        const code = [
          `import { x } from "./dep${i}";`,
          ...Array.from({ length: 4 }, (_, fn) =>
            [
              `export function fn_${i}_${fn}(v: number): number {`,
              ...Array.from({ length: 20 }, (_, k) => `  const a_${i}_${k} = v + ${k} + ${fn};`),
              `  return a_${i}_0 + a_${i}_19;`,
              "}",
            ].join("\n"),
          ),
        ].join("\n");
        messages.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `t${i}`, content: code }],
        });
      }
      messages.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
      messages.push({ role: "user", content: "next" });
      return { model: "llama3.1:8b", messages };
    };
    const lim: ProxyLimits = { ...baseLim, archiveAt: 0.25, archiveStep: 4, keepRecentMessages: 4 };
    const b = makeBody(32);
    const res = transformAnthropic(b, lim, realArchiver());
    expect(res.stats.folded).toBeGreaterThanOrEqual(4);
    expect(res.stats.folded % lim.archiveStep).toBe(0);
    expect(countTokens(JSON.stringify(res.body))).toBeLessThan(countTokens(JSON.stringify(b)) * 0.7);
  });

  test("5. User RAG <document> blocks compress while user question stays verbatim", () => {
    const doc = Array.from(
      { length: 80 },
      (_, i) =>
        `## Section ${i}\nRoutine operational boilerplate description for service node ${i} across staging clusters.\n`,
    ).join("\n");
    const question = "Which node sets retry_after_ms?";
    const msg = `<document>\n${doc}\n## Retry Policy\nSet retry_after_ms=250 on 429.\n</document>\n\n${question}`;
    const body = { model: "claude-sonnet-4", messages: [{ role: "user", content: msg }] };
    const r = transformAnthropic(body, baseLim, realArchiver());
    const out = r.body.messages[0].content as string;
    expect(out).toContain('<document compressed="true">');
    expect(out).toContain(question);
    expect(countTokens(out)).toBeLessThan(countTokens(msg) * 0.6);
  });

  test("5. CacheAligner: detects volatile system timestamps/UUIDs and places cache mark skipping trailing thinking block", () => {
    const body = {
      model: "claude-sonnet-4",
      system: "Now: 2026-12-05T18:00:00Z request_id=123e4567-e89b-12d3-a456-426614174000",
      tools: [],
      messages: [
        { role: "user", content: "a" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "answer" },
            { type: "thinking", thinking: "t", signature: "s" },
          ],
        },
        { role: "user", content: "b" },
      ],
    };
    const r = transformAnthropic(body, { ...baseLim, terse: false }, realArchiver());
    expect(r.stats.volatilePrefix).toBeGreaterThanOrEqual(2);
    expect(r.body.messages[1].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(r.body.messages[1].content[1].cache_control).toBeUndefined();
  });

  test("5. Cache-Economics DP defers unprofitable compaction inside active cached prefix", () => {
    expect(cacheBreakEven(20_000, 1_000, 6)).toBe(false);
    expect(cacheBreakEven(1_000, 2_000, 6)).toBe(true);

    const messages: Array<{ role: string; content: unknown }> = [];
    for (let i = 0; i < 4; i++) {
      messages.push({ role: "user", content: `turn ${i}` });
      messages.push({
        role: "assistant",
        content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { path: `f${i}.ts` } }],
      });
      const code = [
        `import { x } from "./dep${i}";`,
        ...Array.from({ length: 4 }, (_, fn) =>
          [
            `export function fn_${i}_${fn}(v: number): number {`,
            ...Array.from({ length: 20 }, (_, k) => `  const a_${i}_${k} = v + ${k} + ${fn};`),
            `  return a_${i}_0 + a_${i}_19;`,
            "}",
          ].join("\n"),
        ),
      ].join("\n");
      messages.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `t${i}`, content: code }],
      });
    }
    // Huge non-foldable assistant/user tail before the cache checkpoint => mutating turns 0..3 would bust the whole cache!
    const largeDialogue = Array.from({ length: 2000 }, (_, k) => `fact_${k}=verified`).join(" ");
    for (let j = 0; j < 6; j++) {
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: `summary_${j} ${largeDialogue}` }],
      });
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `ack_${j}`,
            ...(j === 5 ? { cache_control: { type: "ephemeral" } } : {}),
          },
        ],
      });
    }
    messages.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
    messages.push({ role: "user", content: "next" });

    const body = { model: "claude-sonnet-4", messages };
    const lim: ProxyLimits = { ...baseLim, archiveAt: 0.4, archiveStep: 4, keepRecentMessages: 4 };
    const r = transformAnthropic(body, lim, realArchiver());
    expect(r.stats.cacheDeferred).toBeGreaterThanOrEqual(1);
    expect(r.stats.folded).toBe(0);
  });

  test("5. Gemini proxy parity compresses functionResponse, cross-turn duplicates, and <document> parts", () => {
    const repeatedTool = Array.from(
      { length: 180 },
      (_, i) => `PASS tests/mod_${i}.test.ts ok (${i} ms)`,
    ).join("\n");
    const sharedTail = Array.from({ length: 18 }, (_, i) => `shared_gemini_line_${i}=true`).join("\n");
    const doc = Array.from(
      { length: 90 },
      (_, i) => `## Section ${i}\nBoilerplate Gemini retrieval context note for cluster ${i}.\n`,
    ).join("\n");
    const geminiBody = {
      model: "gemini-2.5-pro",
      systemInstruction: {
        parts: [{ text: "Now=2026-12-05T18:50:00Z trace_id=req-99" }],
      },
      tools: [
        {
          functionDeclarations: [
            { name: "bash", description: "Execute shell commands safely. ".repeat(80), parameters: {} },
          ],
        },
      ],
      contents: [
        {
          role: "model",
          parts: [{ functionCall: { name: "bash", args: { command: "test" } } }],
        },
        {
          role: "user",
          parts: [{ functionResponse: { name: "bash", response: { output: repeatedTool } } }],
        },
        {
          role: "model",
          parts: [{ functionCall: { name: "read_extra", args: {} } }],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "read_extra",
                response: { output: `${sharedTail}\nextra_1=1\nextra_2=2` },
              },
            },
          ],
        },
        {
          role: "model",
          parts: [{ functionCall: { name: "read_extra_2", args: {} } }],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "read_extra_2",
                response: { output: `${sharedTail}\nextra_3=3` },
              },
            },
          ],
        },
        {
          role: "user",
          parts: [
            { text: `<document>\n${doc}\n## Quota\nrate_limit=900\n</document>\n\nWhat is rate_limit?` },
          ],
        },
      ],
    };
    const r = transformGemini(geminiBody, baseLim, realArchiver());
    expect(r.stats.trimmedBytes).toBeGreaterThan(500);
    expect(r.stats.folded).toBeGreaterThanOrEqual(2);
    expect(r.stats.deduped).toBe(1);
    expect(r.stats.volatilePrefix).toBeGreaterThanOrEqual(2);
    expect(r.stats.tokensSaved).toBeGreaterThan(500);
    expect(String(r.body.contents[1].parts[0].functionResponse.response.output)).toContain("[sieve s_");
    expect(String(r.body.contents[5].parts[0].functionResponse.response.output)).toContain(
      "identical to lines",
    );
    const userDocOut = String(r.body.contents[6].parts[0].text);
    expect(userDocOut).toContain('<document compressed="true">');
    expect(userDocOut).toContain("What is rate_limit?");
    expect(countTokens(JSON.stringify(r.body))).toBeLessThan(countTokens(JSON.stringify(geminiBody)) * 0.5);
  });
});
