import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySetup, restoreBackup } from "@sieve/adapter-kit";
import {
  capabilities,
  editedPath,
  planSetup,
  readRequest,
  readWasWhole,
  render,
  setupSpec,
  todoList,
  toEvent,
  verifySetup,
} from "../src/index.ts";

const ev = (name: string, extra: Record<string, unknown>) =>
  toEvent(name, { session_id: "q1", cwd: "/w", hook_event_name: name, ...extra }, 1);

describe("qwen-code events (shapes from Qwen Code's hooks documentation)", () => {
  test("PostToolUse: llmContent as a string or parts, tool family, MCP server, error flag", () => {
    const a = ev("PostToolUse", {
      tool_name: "run_shell_command",
      tool_input: { command: "npm test" },
      tool_response: { llmContent: "out", returnDisplay: "out" },
    });
    expect(a).toMatchObject({ kind: "tool.after", tool: { family: "shell" }, output: { text: "out" } });
    const b = ev("PostToolUse", {
      tool_name: "mcp__sieve__sieve_run",
      tool_input: {},
      tool_response: { llmContent: [{ text: "a" }, { text: "b" }], error: { message: "x" } },
    });
    expect(b).toMatchObject({
      tool: { family: "mcp", server: "sieve" },
      output: { text: "a\nb", isError: true },
    });
    const c = ev("PostToolUse", {
      tool_name: "read_file",
      tool_input: {},
      tool_response: { returnDisplay: "shown" },
    });
    expect(c).toMatchObject({ tool: { family: "read" }, output: { text: "shown" } });
    const d = ev("PostToolUse", { tool_name: "grep_search", tool_input: {}, tool_response: "plain" });
    expect(d).toMatchObject({ tool: { family: "search" }, output: { text: "plain" } });
  });

  test("a subagent call gets its own context", () => {
    const e = ev("PreToolUse", { tool_name: "read_file", tool_input: {}, agent_id: "ag7" });
    expect(e?.base.context).toBe("sub:ag7");
    expect(ev("PreToolUse", { tool_name: "read_file", tool_input: {} })?.base.context).toBe("main");
  });

  test("lifecycle: sources, the submitted prompt only, compaction trigger", () => {
    expect(ev("SessionStart", { source: "compact" })).toMatchObject({
      kind: "session.start",
      source: "compact",
    });
    expect(ev("SessionStart", { source: "weird" })).toMatchObject({ source: "startup" });
    expect(ev("UserPromptSubmit", { prompt: "expanded", submitted_prompt: "hi" })).toMatchObject({
      kind: "prompt.submit",
      prompt: "hi",
    });
    // Without the user's own text (retries, continuations, channel turns) Sieve must not treat it as a prompt.
    expect(ev("UserPromptSubmit", { prompt: "expanded" })).toBeNull();
    expect(ev("UserPromptSubmit", { prompt: "x", submitted_prompt: "  " })).toBeNull();
    expect(ev("PreCompact", { trigger: "manual" })).toMatchObject({
      kind: "compact.before",
      trigger: "manual",
    });
    expect(ev("PreCompact", { trigger: "auto" })).toMatchObject({ trigger: "auto" });
    expect(ev("Stop", {})).toMatchObject({ kind: "turn.end" });
    expect(ev("SessionEnd", { reason: "exit" })).toMatchObject({ kind: "session.end", reason: "exit" });
    expect(ev("Notification", {})).toBeNull();
    expect(toEvent("Stop", null, 1)).toBeNull();
  });

  test("render: permission decisions, context where Qwen delivers it, never a replacement", () => {
    const before = ev("PreToolUse", { tool_name: "read_file", tool_input: { file_path: "a" } })!;
    expect(JSON.parse(render(before, { decision: { action: "deny", reason: "outline" } }, {}))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "outline",
      },
    });
    expect(JSON.parse(render(before, { decision: { action: "ask", reason: "sure?" } }, {}))).toMatchObject({
      hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "sure?" },
    });
    const p = ev("UserPromptSubmit", { prompt: "x", submitted_prompt: "x" })!;
    expect(JSON.parse(render(p, { context: "ctx" }, {}))).toEqual({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "ctx" },
    });
    const after = ev("PostToolUse", { tool_name: "run_shell_command", tool_input: {}, tool_response: {} })!;
    expect(JSON.parse(render(after, { context: "note", replaceOutput: "receipt" }, {}))).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "note" },
    });
    expect(render(after, { replaceOutput: "receipt" }, {})).toBe("");
    expect(render(p, {}, {})).toBe("");
    expect(capabilities.replace).toBe("none");
    expect(capabilities.support).toBe("preview");
  });

  test("reads, edits, todos", () => {
    expect(readRequest({ file_path: "a.ts" })).toEqual({ path: "a.ts", full: true });
    expect(readRequest({ file_path: "a.ts", offset: 10 })).toEqual({ path: "a.ts", full: false });
    expect(readRequest({ file_path: "a.ts", limit: 10 })).toEqual({ path: "a.ts", full: false });
    expect(readRequest("a")).toBeNull();
    expect(readWasWhole({ llmContent: "abc" })).toBe(true);
    expect(
      readWasWhole({
        llmContent:
          "IMPORTANT: The file content has been truncated.\nShowing lines 1-2000 of 5000 total lines.",
      }),
    ).toBe(false);
    expect(editedPath({ file_path: "/a/b.ts" })).toBe("/a/b.ts");
    expect(editedPath({})).toBeNull();
    expect(
      todoList("todo_write", { todos: [{ content: "a", status: "completed" }, { content: "b" }] }),
    ).toEqual([
      { content: "a", status: "completed" },
      { content: "b", status: "pending" },
    ]);
    expect(todoList("read_file", {})).toBeNull();
  });
});

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "sieve-qw-"));
  mkdirSync(join(dir, ".qwen"));
  mkdirSync(join(dir, "bin"));
  const shimPath = join(dir, "bin", "sieve-hook");
  const sievePath = join(dir, "bin", "sieve");
  for (const f of [shimPath, sievePath]) {
    writeFileSync(f, "#!/bin/sh\n");
    chmodSync(f, 0o755);
  }
  const settingsFile = join(dir, ".qwen", "settings.json");
  const user = {
    theme: "Dracula",
    hooks: { PreToolUse: [{ matcher: "write_file", hooks: [{ type: "command", command: "./lint.sh" }] }] },
    mcpServers: { other: { command: "x" } },
  };
  const text = `${JSON.stringify(user, null, 2)}\n`;
  writeFileSync(settingsFile, text);
  return {
    dir,
    settingsFile,
    text,
    opts: { home: dir, shimPath, sievePath, backupRoot: join(dir, "backups") },
  };
}

describe("qwen-code setup", () => {
  test("adds Sieve's hooks and MCP server next to the user's; twice changes nothing; remove restores", () => {
    const s = sandbox();
    expect(planSetup(s.opts)).toHaveLength(1);
    const r = applySetup(setupSpec, s.opts);
    expect(r.verified).toBe(true);
    const after = JSON.parse(readFileSync(s.settingsFile, "utf8"));
    expect(after.theme).toBe("Dracula");
    expect(after.mcpServers.other).toEqual({ command: "x" });
    expect(after.mcpServers.sieve).toEqual({ command: s.opts.sievePath, args: ["mcp"] });
    expect(after.hooks.PreToolUse).toHaveLength(2);
    expect(after.hooks.PreToolUse[0].hooks[0].command).toBe("./lint.sh");
    // Qwen Code reads a command hook's timeout in SECONDS (a value of 1000 or more is read as milliseconds).
    expect(after.hooks.PreToolUse[1]).toEqual({
      matcher: ".*",
      hooks: [
        { name: "sieve", type: "command", command: `${s.opts.shimPath} qwen-code PreToolUse`, timeout: 5 },
      ],
    });
    expect(Object.keys(after.hooks).sort()).toEqual(
      [
        "PostToolUse",
        "PreCompact",
        "PreToolUse",
        "SessionEnd",
        "SessionStart",
        "Stop",
        "SubagentStart",
        "UserPromptSubmit",
      ].sort(),
    );
    expect(planSetup(s.opts)).toEqual([]);
    applySetup(setupSpec, s.opts, true);
    expect(JSON.parse(readFileSync(s.settingsFile, "utf8"))).toEqual(JSON.parse(s.text));
    expect(restoreBackup(r.backupDir!)).toEqual([s.settingsFile]);
    expect(readFileSync(s.settingsFile, "utf8")).toBe(s.text);
  });

  test("verify reports hooks turned off and a missing shim", () => {
    const s = sandbox();
    applySetup(setupSpec, s.opts);
    const cur = JSON.parse(readFileSync(s.settingsFile, "utf8"));
    writeFileSync(s.settingsFile, JSON.stringify({ ...cur, disableAllHooks: true }));
    expect(verifySetup(s.opts)).toEqual([
      `hooks are turned off (disableAllHooks = true in ${s.settingsFile})`,
    ]);
    expect(verifySetup({ ...s.opts, shimPath: "/nope" })).toContain("shim not found at /nope");
  });
});
