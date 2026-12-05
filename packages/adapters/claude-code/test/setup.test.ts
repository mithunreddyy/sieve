import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixFor } from "@sieve/adapter-kit";
import { archiveId } from "@sieve/core";
import {
  applySetup,
  EVENTS,
  outputText,
  planSetup,
  render,
  restoreBackup,
  toEvent,
  verifySetup,
} from "../src/index.ts";

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "sieve-cc-"));
  const configDir = join(dir, ".claude");
  mkdirSync(configDir);
  const shimPath = join(dir, "bin", "sieve-hook");
  const sievePath = join(dir, "bin", "sieve");
  mkdirSync(join(dir, "bin"));
  for (const f of [shimPath, sievePath]) {
    writeFileSync(f, "#!/bin/sh\n");
    chmodSync(f, 0o755);
  }
  const userSettings = {
    model: "opus",
    hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "prettier --write" }] }] },
  };
  const settingsText = `${JSON.stringify(userSettings, null, 4)}\n`;
  writeFileSync(join(configDir, "settings.json"), settingsText);
  const stateFile = join(dir, ".claude.json");
  const stateText = JSON.stringify({ numStartups: 3, mcpServers: { other: { command: "x" } } });
  writeFileSync(stateFile, stateText);
  const opts = { configDir, stateFile, shimPath, sievePath, backupRoot: join(dir, "backups") };
  return { dir, configDir, stateFile, opts, settingsText, stateText };
}

describe("claude-code setup", () => {
  test("adds only Sieve's entries, keeps the user's, and backs up first", () => {
    const s = sandbox();
    const r = applySetup(s.opts);
    expect(r.verified).toBe(true);
    const settings = JSON.parse(readFileSync(join(s.configDir, "settings.json"), "utf8"));
    expect(settings.model).toBe("opus");
    expect(settings.hooks.PostToolUse).toHaveLength(2);
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toBe("prettier --write");
    expect(settings.hooks.PostToolUse[1].hooks[0].command).toBe(`${s.opts.shimPath} claude-code PostToolUse`);
    expect(Object.keys(settings.hooks).sort()).toEqual([
      "PostToolUse",
      "PostToolUseFailure",
      "PreCompact",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "SubagentStart",
      "UserPromptSubmit",
    ]);
    const state = JSON.parse(readFileSync(s.stateFile, "utf8"));
    expect(state.numStartups).toBe(3);
    expect(state.mcpServers.other).toEqual({ command: "x" });
    expect(state.mcpServers.sieve.args).toEqual(["mcp"]);
    expect(readFileSync(join(r.backupDir!, "0-settings.json"), "utf8")).toBe(s.settingsText);
    expect(verifySetup(s.opts)).toEqual([]);
  });

  test("running it twice changes nothing the second time", () => {
    const s = sandbox();
    applySetup(s.opts);
    const after = readFileSync(join(s.configDir, "settings.json"), "utf8");
    expect(planSetup(s.opts)).toEqual([]);
    const r = applySetup(s.opts);
    expect(r.changes).toEqual([]);
    expect(r.backupDir).toBeNull();
    expect(readFileSync(join(s.configDir, "settings.json"), "utf8")).toBe(after);
  });

  test("a rerun after another tool added hooks behind Sieve's changes nothing", () => {
    const s = sandbox();
    applySetup(s.opts);
    const file = join(s.configDir, "settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    for (const ev of ["UserPromptSubmit", "PreToolUse"])
      settings.hooks[ev].push({ hooks: [{ type: "command", command: `other-tool ${ev}`, timeout: 30 }] });
    const text = `${JSON.stringify(settings, null, 2)}\n`;
    writeFileSync(file, text);
    expect(planSetup(s.opts)).toEqual([]);
    expect(applySetup(s.opts).changes).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  test("--remove strips Sieve and leaves the user's config equivalent to before", () => {
    const s = sandbox();
    applySetup(s.opts);
    applySetup(s.opts, true);
    expect(JSON.parse(readFileSync(join(s.configDir, "settings.json"), "utf8"))).toEqual(
      JSON.parse(s.settingsText),
    );
    expect(JSON.parse(readFileSync(s.stateFile, "utf8"))).toEqual(JSON.parse(s.stateText));
  });

  test("a failed check rolls every file back, byte for byte", () => {
    const s = sandbox();
    const r = applySetup({ ...s.opts, shimPath: join(s.dir, "missing-shim") });
    expect(r.rolledBack).toBe(true);
    expect(r.error).toContain("shim not found");
    expect(readFileSync(join(s.configDir, "settings.json"), "utf8")).toBe(s.settingsText);
    expect(readFileSync(s.stateFile, "utf8")).toBe(s.stateText);
  });

  test("files that did not exist are removed again on rollback", () => {
    const dir = mkdtempSync(join(tmpdir(), "sieve-cc-"));
    const opts = {
      configDir: join(dir, "c"),
      stateFile: join(dir, "s.json"),
      shimPath: join(dir, "nope"),
      sievePath: "/bin/sh",
      backupRoot: join(dir, "b"),
    };
    const r = applySetup(opts);
    expect(r.rolledBack).toBe(true);
    expect(existsSync(join(dir, "c", "settings.json"))).toBe(false);
    expect(existsSync(join(dir, "s.json"))).toBe(false);
  });

  test("a backup can be restored", () => {
    const s = sandbox();
    const r = applySetup(s.opts);
    restoreBackup(r.backupDir!);
    expect(readFileSync(join(s.configDir, "settings.json"), "utf8")).toBe(s.settingsText);
  });

  test("refuses to touch a settings file that is not valid JSON", () => {
    const s = sandbox();
    writeFileSync(join(s.configDir, "settings.json"), "{ not json");
    expect(() => planSetup(s.opts)).toThrow();
    expect(readFileSync(join(s.configDir, "settings.json"), "utf8")).toBe("{ not json");
  });
});

describe("claude-code event mapping", () => {
  test("maps every registered hook to a shared event", () => {
    const base = { session_id: "s", cwd: "/w" };
    const kinds = [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PreCompact",
      "SubagentStart",
      "Stop",
      "SessionEnd",
    ].map((e) => toEvent(e, { ...base, hook_event_name: e }, 0)?.kind);
    expect(kinds).toEqual([
      "session.start",
      "prompt.submit",
      "tool.before",
      "tool.after",
      "tool.after",
      "compact.before",
      "subagent.start",
      "turn.end",
      "session.end",
    ]);
  });
  test("reads Bash, MCP and Read results", () => {
    expect(outputText({ stdout: "a", stderr: "b", interrupted: false })).toEqual({
      text: "a\nb",
      isError: false,
    });
    expect(outputText([{ type: "text", text: "x" }, { type: "image" }])).toEqual({
      text: "x",
      isError: false,
    });
    expect(outputText({ type: "text", file: { content: "src" } }).text).toBe("src");
    expect(outputText({ stdout: "", stderr: "", interrupted: true }).isError).toBe(true);
  });
  test("renders a replacement in the original shape and context only where allowed", () => {
    const raw = {
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_response: { stdout: "long", stderr: "e", interrupted: false },
    };
    const ev = toEvent("PostToolUse", raw, 0)!;
    const out = JSON.parse(render(ev, { replaceOutput: "receipt" }, raw));
    expect(out.hookSpecificOutput.updatedToolOutput).toEqual({
      stdout: "receipt",
      stderr: "",
      interrupted: false,
    });
    const stop = toEvent("Stop", { session_id: "s1", hook_event_name: "Stop" }, 0)!;
    expect(render(stop, { context: "nope" }, {})).toBe("");
    expect(archiveId("x")).toMatch(/^s_/);
  });
});

describe("PostToolUseFailure (ADR 0033)", () => {
  const failed = (extra: Record<string, unknown> = {}) => ({
    session_id: "s1",
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    tool_input: { command: "bun test" },
    error: "Exit code 1\nerror: expected token",
    ...extra,
  });
  test("is a tool.after with the error as its output, marked as not replaceable", () => {
    const ev = toEvent("PostToolUseFailure", failed(), 0)!;
    expect(ev).toMatchObject({
      kind: "tool.after",
      output: { text: "Exit code 1\nerror: expected token", isError: true },
      noReplace: true,
    });
  });
  test("a user interrupt is not an error", () => {
    const ev = toEvent("PostToolUseFailure", failed({ is_interrupt: true }), 0)!;
    expect(ev.kind === "tool.after" && ev.output.isError).toBe(false);
  });
  test("renders under its own event name, with context and never a replaced output", () => {
    const raw = failed();
    const ev = toEvent("PostToolUseFailure", raw, 0)!;
    const out = JSON.parse(render(ev, { replaceOutput: "receipt", context: "note" }, raw));
    expect(out).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "note" },
    });
    expect(render(ev, { replaceOutput: "receipt" }, raw)).toBe("");
  });
});

describe("tool response shapes", () => {
  test("Grep content mode is read and replaced in its own shape", async () => {
    const { outputText, replacementFor } = await import("../src/index.ts");
    const grep = { mode: "content", numFiles: 2, filenames: [], content: "a.ts:1:x\nb.ts:2:y", numLines: 2 };
    expect(outputText(grep).text).toBe("a.ts:1:x\nb.ts:2:y");
    expect(replacementFor(grep, "R")).toEqual({ ...grep, content: "R" });
  });
  test("Grep file lists are read but never rewritten", async () => {
    const { outputText, replacementFor } = await import("../src/index.ts");
    const files = { mode: "files_with_matches", numFiles: 2, filenames: ["a.ts", "b.ts"] };
    expect(outputText(files).text).toBe("a.ts\nb.ts");
    expect(replacementFor(files, "R")).toBeUndefined();
  });
  test("unknown object shapes are never replaced", async () => {
    const { replacementFor, render, toEvent } = await import("../src/index.ts");
    expect(replacementFor({ weird: 1 }, "R")).toBeUndefined();
    const raw = {
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "X",
      tool_response: { weird: 1 },
    };
    expect(render(toEvent("PostToolUse", raw, 0)!, { replaceOutput: "R" }, raw)).toBe("");
  });
});

describe("claude-code through the Sieve plugin", () => {
  function withPlugin(enabled?: boolean) {
    const s = sandbox();
    mkdirSync(join(s.configDir, "plugins"));
    writeFileSync(
      join(s.configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "sieve@sieve": [{ scope: "user", version: "0.1.0" }] } }),
    );
    if (enabled !== undefined) {
      const settings = JSON.parse(s.settingsText);
      writeFileSync(
        join(s.configDir, "settings.json"),
        JSON.stringify({ ...settings, enabledPlugins: { "sieve@sieve": enabled } }),
      );
    }
    // the plugin runs binaries from ~/.sieve/bin; here, the sandbox's bin folder
    return { ...s, opts: { ...s.opts, pluginBinDir: join(s.dir, "bin") } };
  }

  test("setup refuses to register hooks a second time, and says how to choose", () => {
    const s = withPlugin();
    expect(() => planSetup(s.opts)).toThrow("claude plugin uninstall sieve@sieve");
    expect(() => planSetup(s.opts, true)).not.toThrow(); // removing old setup entries is always allowed
  });

  test("a plugin-only install is healthy when its binaries are installed, and says what to run when not", () => {
    const s = withPlugin();
    expect(verifySetup(s.opts)).toEqual([]);
    const missing = { ...s.opts, pluginBinDir: join(s.dir, "nowhere") };
    expect(verifySetup(missing)).toEqual([
      `the Sieve plugin is installed but its binaries are not (${join(s.dir, "nowhere")}): run /sieve:install`,
    ]);
  });

  test("plugin and setup hooks together are reported (the plugin route stays silent, but one should go)", () => {
    const s = withPlugin();
    const settings = JSON.parse(s.settingsText);
    settings.hooks.PostToolUse.push({
      matcher: "*",
      hooks: [{ type: "command", command: `${s.opts.shimPath} claude-code PostToolUse` }],
    });
    writeFileSync(join(s.configDir, "settings.json"), JSON.stringify(settings));
    expect(verifySetup(s.opts)[0]).toContain("sieve setup --remove --agents claude-code");
  });

  test("an installed plugin copy that misses one of Sieve's hooks is reported as out of date", () => {
    const s = withPlugin();
    const install = join(s.dir, "plugin-cache");
    mkdirSync(join(install, "hooks"), { recursive: true });
    writeFileSync(
      join(s.configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "sieve@sieve": [{ scope: "user", installPath: install }] } }),
    );
    const hooksFile = (events: readonly string[]) =>
      writeFileSync(
        join(install, "hooks", "hooks.json"),
        JSON.stringify({ hooks: Object.fromEntries(events.map((e) => [e, []])) }),
      );
    hooksFile(EVENTS.filter((e) => e !== "PostToolUseFailure"));
    expect(verifySetup(s.opts)).toEqual([
      "the Sieve plugin (sieve@sieve) is out of date: it does not register PostToolUseFailure. Reinstall it, then restart Claude Code: claude plugin uninstall sieve@sieve && claude plugin install sieve@sieve",
    ]);
    expect(fixFor("claude-code", verifySetup(s.opts))).toBe(
      "claude plugin uninstall sieve@sieve && claude plugin install sieve@sieve",
    );
    hooksFile(EVENTS);
    expect(verifySetup(s.opts)).toEqual([]);
  });

  test("a disabled plugin counts as not installed", () => {
    const s = withPlugin(false);
    expect(() => planSetup(s.opts)).not.toThrow();
    expect(verifySetup(s.opts).some((p) => p.includes("is not registered"))).toBe(true);
  });
});

describe("fix line", () => {
  test("a problem that names its own fix wins; otherwise re-run setup", async () => {
    const { fixFor } = await import("@sieve/adapter-kit");
    expect(fixFor("claude-code", ["hook Stop is not registered"])).toBe("sieve setup --agents claude-code");
    expect(
      fixFor("claude-code", [
        "the Sieve plugin is installed but its binaries are not (/h/bin): run /sieve:install",
      ]),
    ).toBe("/sieve:install");
    expect(
      fixFor("claude-code", [
        "Sieve is registered twice: … remove them to use the plugin: sieve setup --remove --agents claude-code",
      ]),
    ).toBe("sieve setup --remove --agents claude-code");
    expect(fixFor("kiro", ["MCP command not found: /x/sieve"])).toBe("sieve setup --agents kiro");
  });
});
