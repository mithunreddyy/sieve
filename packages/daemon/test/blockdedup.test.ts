import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import * as claudeCode from "@sieve/adapter-claude-code";
import { archiveId } from "@sieve/core";
import { Daemon, handleHook } from "../src/index.ts";
import { ADAPTERS } from "../src/pipeline.ts";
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
  await daemon.stop();
  env.cleanup();
});

// About 3.5 KB: over the pass threshold, under the 4 KB fold threshold, so it reaches the agent whole.
const shared = Array.from(
  { length: 40 },
  (_, i) => `  dependency ${i}: @scope/package-${i}@1.${i}.0 resolved from the registry mirror`,
);
const lines = (head: string, tail: string) => [head, ...shared, tail].join("\n");

function bash(session: string, command: string, stdout: string, extra: Record<string, unknown> = {}) {
  const out = handleHook(daemon.ctx, "claude-code", "PostToolUse", {
    session_id: session,
    cwd: repo,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command },
    tool_response: { stdout, stderr: "", interrupted: false, isImage: false },
    ...extra,
  }).stdout;
  return out
    ? (JSON.parse(out).hookSpecificOutput?.updatedToolOutput?.stdout as string | undefined)
    : undefined;
}

describe("cross-call block dedup", () => {
  test("second output sharing a block is shortened and expands exactly", () => {
    expect(bash("d1", "npm ls", lines("deps of app:", "done"))).toBeUndefined();
    const second = lines("deps of app (again):", "done again");
    const out = bash("d1", "npm ls --all", second);
    expect(out).toBeDefined();
    expect(out).toContain("deps of app (again):");
    expect(out).toContain("done again");
    expect(out).toMatch(/\[lines 2–41 \(40 lines\): identical to lines 2–41 of s_\w+/);
    const id = out!.match(/whole output: sieve_get \{"id":"(s_\w+)"\}/)![1]!;
    const { store } = daemon.ctx.project(repo);
    expect(store.get(id)!.text).toBe(second);
    const src = out!.match(/of (s_\w+), shown/)![1]!;
    const srcLines = store.get(src)!.text.split("\n");
    expect(srcLines.slice(1, 41)).toEqual(second.split("\n").slice(1, 41));
  });

  test("another session sees nothing of the first", () => {
    expect(bash("d2", "npm ls --all", lines("deps of app (again):", "done again"))).toBeUndefined();
  });

  test("a new epoch starts an empty index", () => {
    bash("d3", "npm ls", lines("first:", "end"));
    daemon.ctx.project(repo).store.bumpEpoch("d3");
    expect(bash("d3", "npm ls --all", lines("after compaction:", "end"))).toBeUndefined();
  });

  test("errors are never deduplicated", () => {
    bash("d4", "npm ls", lines("first:", "end"));
    const out = handleHook(daemon.ctx, "claude-code", "PostToolUseFailure", {
      session_id: "d4",
      cwd: repo,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "npm ls --all" },
      error: lines("npm ERR! missing peer:", "npm ERR! end"),
    }).stdout;
    expect(out).not.toContain("identical to lines");
    // The event was handled, not dropped (before ADR 0033 this test passed on an ignored event).
    const store = daemon.ctx.project(repo).store;
    expect(store.info(archiveId(lines("npm ERR! missing peer:", "npm ERR! end")))).not.toBeNull();
  });

  test("PostToolUseFailure: a large failure is archived and logged as an error, never replaced or counted", () => {
    const store = daemon.ctx.project(repo).store;
    const big = [
      ...Array.from({ length: 300 }, (_, i) => `  at frame${i} (src/deep/module${i}.ts:${i + 1}:7)`),
      "TypeError: Cannot read properties of undefined (reading 'kind')",
    ].join("\n");
    const error = `Exit code 1\n${big}`;
    const { folds, tokensIn } = daemon.ctx.counters;
    const out = handleHook(daemon.ctx, "claude-code", "PostToolUseFailure", {
      session_id: "f1",
      cwd: repo,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "bun test parser" },
      error,
    }).stdout;
    expect(out).not.toContain("updatedToolOutput"); // Claude Code has no way to replace it
    expect(daemon.ctx.counters.folds).toBe(folds);
    expect(daemon.ctx.counters.tokensIn).toBe(tokensIn); // no saving claimed
    expect(store.get(archiveId(error))?.text).toBe(error); // searchable and expandable, exactly
    const row = store.log.row("f1", store.log.lastSeq("f1"));
    expect(row?.kind).toBe("error");
  });

  test("a folded (receipt) output is not indexed", () => {
    const big = Array.from({ length: 400 }, (_, i) => `PASS src/feature${i}/widget.test.ts (${i % 97} ms)`);
    expect(bash("d5", "npm test", big.join("\n"))).toContain("[sieve");
    // The agent saw a receipt, not these lines: repeating some of them is not "shown earlier".
    expect(
      bash("d5", "npm test -- --only", ["subset:", ...big.slice(0, 60), "end"].join("\n")),
    ).toBeUndefined();
  });
});

describe("cross-call block dedup: what is indexed", () => {
  test("a Read result is not indexed, so a command repeating its lines passes whole", () => {
    const body = lines("file head:", "file end");
    handleHook(daemon.ctx, "claude-code", "PostToolUse", {
      session_id: "d6",
      cwd: repo,
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { file_path: join(repo, "x.txt") },
      tool_response: { type: "text", file: { filePath: join(repo, "x.txt"), content: body } },
    });
    expect(bash("d6", "cat x.txt", body)).toBeUndefined();
  });
});

describe("cross-call block dedup: compaction signal", () => {
  test("an agent without a reliable compaction signal gets no dedup", () => {
    ADAPTERS.unsure = {
      ...claudeCode,
      capabilities: { ...claudeCode.capabilities, compaction: "manual-only" },
    };
    const post = (command: string, stdout: string) => {
      const out = handleHook(daemon.ctx, "unsure", "PostToolUse", {
        session_id: "d7",
        cwd: repo,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command },
        tool_response: { stdout, stderr: "", interrupted: false, isImage: false },
      }).stdout;
      return out
        ? (JSON.parse(out).hookSpecificOutput?.updatedToolOutput?.stdout as string | undefined)
        : undefined;
    };
    expect(post("npm ls", lines("a:", "b"))).toBeUndefined();
    expect(post("npm ls --all", lines("c:", "d"))).toBeUndefined();
  });
});
