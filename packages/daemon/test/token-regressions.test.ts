import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { countTokens, initOutlines, outline, ProjectStore, paths, resolveProject } from "@sieve/core";
import { PROTOCOL_VERSION, type ToolResult } from "@sieve/protocol";
import { Daemon, handleHook } from "../src/index.ts";
import { freshHome } from "./helpers.ts";

let env: ReturnType<typeof freshHome>;
let daemon: Daemon;
let repo: string;

beforeAll(async () => {
  env = freshHome();
  repo = join(env.home, "repo");
  mkdirSync(repo, { recursive: true });
  daemon = new Daemon({ idleMinutes: 0, log: () => {} });
  expect(await daemon.start()).toBe(true);
});
afterAll(async () => {
  await daemon.ctx.queue.drain();
  await daemon.stop();
  env.cleanup();
});

function postBash(session: string, command: string, stdout: string) {
  const res = handleHook(daemon.ctx, "claude-code", "PostToolUse", {
    session_id: session,
    cwd: repo,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command },
    tool_response: { stdout, stderr: "", interrupted: false, isImage: false },
  });
  return res.stdout
    ? (JSON.parse(res.stdout).hookSpecificOutput?.updatedToolOutput?.stdout as string | undefined)
    : undefined;
}

async function tool(name: string, args: unknown): Promise<ToolResult> {
  const r = await daemon.handleLine(
    JSON.stringify({ v: PROTOCOL_VERSION, id: "t", type: "tool", tool: name, args, cwd: repo }),
  );
  if (!r.ok) throw new Error(r.error.message);
  return r.result as ToolResult;
}

describe("daemon token-cost regressions", () => {
  test("block dedup never emits a replacement with >= tokens than the original (whitespace-heavy repeat)", () => {
    // Two repeated whitespace-heavy blocks under 4 KB: decideFold passes (>1KB, <=4KB) so dedupOn runs.
    // Byte-based worthIt (>=768 B saved) passes, yet BPE tokens would increase: pipeline must pass it through.
    const wsBlock = Array.from({ length: 12 }, (_, i) => `${" ".repeat(40)}ok ${i}`);
    const first = [...wsBlock, "first unique tail"].join("\n");
    expect(postBash("ws-1", "cmd1", first)).toBeUndefined();

    const second = [
      ...wsBlock,
      "middle line",
      ...wsBlock,
      ...Array.from({ length: 40 }, (_, i) => `unique_tag_${String.fromCharCode(65 + (i % 26))}_${i * 17}`),
    ].join("\n");
    expect(Buffer.byteLength(second)).toBeLessThanOrEqual(4096);
    const out = postBash("ws-1", "cmd2", second);
    expect(out).toBeUndefined();
  });

  test("block dedup applies when it genuinely saves tokens and records honest token counts", () => {
    const shared = Array.from(
      { length: 40 },
      (_, i) => `  dependency ${i}: @scope/package-${i}@1.${i}.0 resolved from the registry mirror`,
    );
    const first = ["deps:", ...shared, "done"].join("\n");
    expect(postBash("tok-dedup", "npm ls", first)).toBeUndefined();

    const second = ["deps again:", ...shared, "done again"].join("\n");
    const out = postBash("tok-dedup", "npm ls --all", second);
    expect(out).toBeDefined();
    expect(countTokens(out!)).toBeLessThan(countTokens(second));

    const db = new Database(paths.projectDb(resolveProject(repo).key), { readonly: true });
    const row = db
      .query(
        "SELECT kind, extractor, tokens_in AS i, tokens_out AS o FROM folds WHERE session_id = 'tok-dedup' ORDER BY id DESC LIMIT 1",
      )
      .get() as { kind: string; extractor: string | null; i: number; o: number };
    db.close();
    expect(row.kind).toBe("fold");
    expect(row.extractor).toBe("dedup");
    expect(row.i).toBe(countTokens(second));
    expect(row.o).toBe(countTokens(out!));
    expect(row.o).toBeLessThan(row.i);
  });

  test("sieve_stats reports net token savings after subtracting delivered hook context injections", async () => {
    const out = Array.from(
      { length: 500 },
      (_, i) => `PASS src/suite_${i}/check.test.ts: suite ${i} passed in ${i % 10} ms`,
    ).join("\n");
    handleHook(daemon.ctx, "claude-code", "UserPromptSubmit", {
      session_id: "net-s",
      cwd: repo,
      hook_event_name: "UserPromptSubmit",
      prompt: "check suite 199 failure",
    });
    const replaced = postBash("net-s", "custom-test-runner", out);
    expect(replaced).toBeDefined();

    const stats = (await tool("sieve_stats", {})).content;
    expect(stats).toContain("Added to context by Sieve in this project:");
    expect(stats).toMatch(/Net: [\d,]+ tokens fewer \([\d,]+ saved on shortened results, minus [\d,]+ added/);
  });

  test("sieve_get records fold expansion tax and updates conformal Wilson upper bound in sieve_stats", async () => {
    const ids: string[] = [];
    for (let run = 0; run < 9; run++) {
      const out = Array.from(
        { length: 500 },
        (_, i) => `PASS src/exp_${run}_${i}.test.ts: suite ${i} passed in ${i % 10} ms`,
      ).join("\n");
      const replaced = postBash(`exp-s-${run}`, "custom-test-runner", out);
      expect(replaced).toBeDefined();
      const m = /\[sieve (s_[a-z2-7]+)\]/.exec(replaced!);
      expect(m).not.toBeNull();
      ids.push(m![1]!);
    }

    // Re-fetch 5 of the 9 folded results via sieve_get (55% expansion rate -> triggers conformal calibration).
    for (const id of ids.slice(0, 5)) {
      const got = await tool("sieve_get", { id });
      expect(got.isError).toBe(false);
    }

    const store = new ProjectStore(resolveProject(repo));
    const exp = store.expansionStats();
    expect(exp.expanded).toBeGreaterThanOrEqual(5);
    expect(exp.wilsonUpper95).toBeGreaterThan(exp.empiricalRate);
    expect(store.conformalRiskFactor("repeats")).toBeGreaterThanOrEqual(1.5);
    store.close();

    const stats = (await tool("sieve_stats", {})).content;
    expect(stats).toContain("Expansion tax (sieve_get re-fetches):");
    expect(stats).toContain("conformal upper bound");
  });

  test("smart read resolves 1-hop cross-file symbol pointers and sieve_stats reports proxy cache-hit telemetry", async () => {
    await initOutlines();
    mkdirSync(join(repo, "src"), { recursive: true });
    const policySrc = [
      "export interface TenantQuota {",
      "  burst: number;",
      "  cooldownMs: number;",
      "}",
      "export function verifyTenantBudget(q: TenantQuota): boolean {",
      "  return q.burst > 0 && q.cooldownMs >= 100;",
      "}",
    ].join("\n");
    writeFileSync(join(repo, "src/policy.ts"), policySrc);
    const handlerSrc = [
      'import { type TenantQuota, verifyTenantBudget } from "./policy";',
      "export function applyTenantPolicy(q: TenantQuota): boolean {",
      "  return verifyTenantBudget(q);",
      "}",
      ...Array.from(
        { length: 280 },
        (_, i) => `export function unrelatedRoute${i}(x: number): number { return x + ${i}; }`,
      ),
    ].join("\n");
    writeFileSync(join(repo, "src/handler.ts"), handlerSrc);

    const proj = resolveProject(repo);
    const store = new ProjectStore(proj);
    store.putFile(
      proj.worktree,
      "src/policy.ts",
      {
        size: Buffer.byteLength(policySrc),
        mtimeMs: 1,
        contentId: "s_policy",
        lang: "typescript",
        lines: policySrc.split("\n").length,
        tokens: countTokens(policySrc),
      },
      outline("src/policy.ts", policySrc),
    );
    store.close();

    const r = (await tool("sieve_read", { path: "src/handler.ts", intent: "applyTenantPolicy" })).content;
    expect(r).toContain("cross-file definitions referenced:");
    expect(r).toContain("src/policy.ts:1-4  export interface TenantQuota");
    expect(r).toContain("src/policy.ts:5-7  export function verifyTenantBudget");

    daemon.ctx.global.db.run(
      `INSERT INTO proxy_calls (at, provider, model, session, status, input_tokens, cache_read, cache_write, output_tokens,
         trimmed_bytes, folded, archived, marks_added, deduped, cache_deferred, volatile_prefix, tokens_saved, dollars)
       VALUES (?, 'anthropic', 'claude-sonnet-4', 'px-test', 200, 1500, 6000, 500, 300, 2000, 3, 1, 2, 1, 1, 0, 4200, 0.01)`,
      [Date.now()],
    );
    const px = daemon.ctx.global.proxySummary();
    expect(px.calls).toBe(1);
    expect(px.cacheHitRate).toBe(0.75);
    expect(px.tokensSaved).toBe(4200);
    expect(px.cacheDeferred).toBe(1);

    const stats = (await tool("sieve_stats", {})).content;
    expect(stats).toContain(
      "Proxy: 1 call(s), cache hit 75% (6,000 read / 500 write / 1,500 uncached), 4,200 input tokens compressed, 1 prefix compaction(s) deferred.",
    );
  });

  test("config.extract.budget_scales widens folded hook receipts through the daemon pipeline", () => {
    const pad = Array.from({ length: 12 }, (_, k) => [`f${k}`, `val_${k}_${"x".repeat(160)}`]);
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: `evt_${i}`,
      tier: i < 5 ? `rare_${i}` : i % 2 === 0 ? "common_a" : "common_b",
      latency: i === 40 ? 9999 : 10,
      ...Object.fromEntries(pad.map(([k, v]) => [k, `${v}_${i}`])),
    }));
    const raw = JSON.stringify(rows, null, 2);
    daemon.ctx.config.extract.budget_scales = {};
    const tight = postBash("s-cal-1", "curl / tight", raw);
    expect(typeof tight).toBe("string");

    daemon.ctx.config.extract.budget_scales = { json: 2.5 };
    try {
      const relaxed = postBash("s-cal-2", "curl / relaxed", raw);
      expect(typeof relaxed).toBe("string");
      expect(relaxed!.length).toBeGreaterThan(tight!.length);
    } finally {
      daemon.ctx.config.extract.budget_scales = {};
    }
  });
});
