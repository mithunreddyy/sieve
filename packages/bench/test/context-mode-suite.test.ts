import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runSearchProbes } from "../src/probes.ts";
import { mulberry32, runBenchSuite } from "../src/suite.ts";

const REPO = resolve(import.meta.dir, "../../..");
const DIST_SIEVE = join(REPO, "dist", "sieve");
const DIST_SHIM = join(REPO, "dist", "sieve-hook");

let tmpRoot: string;
let repoDir: string;
let spaceDir: string;
let lockedDir: string;

beforeAll(() => {
  if (!existsSync(DIST_SIEVE) || !existsSync(DIST_SHIM)) {
    throw new Error("built dist/sieve and dist/sieve-hook required (`bun run build`)");
  }
  tmpRoot = realpathSync.native(mkdtempSync("/tmp/sv-cm-suite-"));
  repoDir = join(tmpRoot, "repo");
  spaceDir = join(tmpRoot, "dir with spaces");
  lockedDir = join(tmpRoot, "locked");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(spaceDir, { recursive: true });
  mkdirSync(lockedDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# sieve test repo\n");
  spawnSync("git", ["init", "-q", repoDir], { stdio: "ignore" });
  chmodSync(lockedDir, 0o500);
});

afterAll(() => {
  try {
    chmodSync(lockedDir, 0o700);
  } catch {}
  rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
});

describe("built-binary fuzz, cache-safety, and Context-Mode-grade suite", () => {
  test("seeded hook fuzz across all 7 adapters never exits non-zero, never hangs, never denies sieve_* tools", () => {
    const ADAPTERS: Array<{
      id: string;
      events: string[];
      preEvent: string;
      shellTool: string;
      fieldStyle: "snake" | "camel" | "opencode";
    }> = [
      {
        id: "claude-code",
        events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"],
        preEvent: "PreToolUse",
        shellTool: "Bash",
        fieldStyle: "snake",
      },
      {
        id: "codex",
        events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"],
        preEvent: "PreToolUse",
        shellTool: "Bash",
        fieldStyle: "snake",
      },
      {
        id: "gemini-cli",
        events: ["SessionStart", "BeforeAgent", "BeforeTool", "AfterTool", "PreCompress"],
        preEvent: "BeforeTool",
        shellTool: "run_shell_command",
        fieldStyle: "snake",
      },
      {
        id: "qwen-code",
        events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"],
        preEvent: "PreToolUse",
        shellTool: "run_shell_command",
        fieldStyle: "snake",
      },
      {
        id: "copilot-cli",
        events: ["sessionStart", "userPromptSubmitted", "preToolUse", "postToolUse"],
        preEvent: "preToolUse",
        shellTool: "bash",
        fieldStyle: "camel",
      },
      {
        id: "cursor",
        events: ["beforeSubmitPrompt", "beforeShellExecution", "afterShellExecution", "beforeReadFile"],
        preEvent: "beforeShellExecution",
        shellTool: "Shell",
        fieldStyle: "camel",
      },
      {
        id: "opencode",
        events: ["session.created", "tool.execute.before", "tool.execute.after"],
        preEvent: "tool.execute.before",
        shellTool: "bash",
        fieldStyle: "opencode",
      },
    ];

    const SEEDS = [1, 7, 42, 1337, 2026];
    const fuzzHome = join(tmpRoot, "fuzz-home");
    mkdirSync(fuzzHome, { recursive: true });
    const pick = <T>(r: () => number, xs: T[]) => xs[Math.floor(r() * xs.length)]!;

    const makePayload = (
      r: () => number,
      a: (typeof ADAPTERS)[number],
      idx: number,
    ): { event: string; stdin: string } => {
      if (idx % 7 === 0) {
        const ownTool = pick(r, [
          "sieve_run",
          "mcp__sieve__sieve_run",
          "mcp__sieve__sieve_search",
          "mcp__sieve__sieve_get",
        ]);
        const base =
          a.fieldStyle === "camel"
            ? {
                sessionId: "s-fuzz",
                cwd: repoDir,
                hookEventName: a.preEvent,
                toolName: ownTool,
                toolArgs: { command: "ls" },
              }
            : a.fieldStyle === "opencode"
              ? { sessionID: "s-fuzz", directory: repoDir, tool: ownTool, args: { command: "ls" } }
              : {
                  session_id: "s-fuzz",
                  cwd: repoDir,
                  hook_event_name: a.preEvent,
                  tool_name: ownTool,
                  tool_input: { command: "ls" },
                };
        return { event: a.preEvent, stdin: JSON.stringify(base) };
      }

      const event = pick(r, a.events);
      const corrupt = idx % 5;
      if (corrupt === 1) return { event, stdin: "{broken json" };
      if (corrupt === 2) return { event, stdin: "\u0000[]not_object" };
      if (corrupt === 3) return { event, stdin: `${'{"a":'.repeat(500)}1${"}".repeat(500)}` };

      const evilCwd = pick(r, [repoDir, spaceDir, lockedDir, join(tmpRoot, "missing"), "", "a\u0000b"]);
      const bigVal = idx % 11 === 0 ? "z".repeat(40_000) : "git status\0line";
      const obj = {
        session_id: "s-fuzz",
        sessionId: "s-fuzz",
        sessionID: "s-fuzz",
        cwd: evilCwd,
        directory: evilCwd,
        hook_event_name: event,
        tool_name: pick(r, [a.shellTool, "Read", "__proto__", "constructor", "toString"]),
        tool_input: { command: bigVal, file_path: join(repoDir, "README.md") },
        tool_response: { stdout: bigVal, stderr: "", interrupted: false },
      };
      return { event, stdin: JSON.stringify(obj) };
    };

    try {
      for (const a of ADAPTERS) {
        for (const seed of SEEDS) {
          const r = mulberry32(seed);
          for (let i = 0; i < 6; i++) {
            const { event, stdin } = makePayload(r, a, i);
            const homeChoice =
              i === 4 ? join(lockedDir, "unwritable") : i === 5 ? join(repoDir, "README.md") : fuzzHome;
            const res = spawnSync(DIST_SHIM, [a.id, event], {
              cwd: repoDir,
              input: stdin,
              encoding: "utf8",
              timeout: 5000,
              env: {
                PATH: process.env.PATH ?? "",
                HOME: homeChoice,
                TMPDIR: tmpRoot,
                SIEVE_HOME: homeChoice,
                SIEVE_BIN: DIST_SIEVE,
                SIEVE_HOOK_TIMEOUT_MS: "2000",
              },
            });
            // Fail-open invariant: hook binary never crashes non-zero and finishes well inside timeout
            expect(res.status).toBe(0);
            const out = (res.stdout ?? "").trim();
            if (out.length > 0) {
              const parsed = JSON.parse(out) as Record<string, unknown>;
              expect(typeof parsed).toBe("object");
              if (i % 7 === 0) {
                expect(out).not.toContain('"deny"');
              }
            }
          }
        }
      }
    } finally {
      spawnSync(DIST_SIEVE, ["daemon", "stop"], {
        cwd: repoDir,
        env: { ...process.env, SIEVE_HOME: fuzzHome },
        stdio: "ignore",
      });
    }
  });

  test("cache-safety: initialize + tools/list schemas are byte-identical across 5 varied env/cwd/locale starts", async () => {
    const TZS = ["UTC", "Asia/Tokyo", "America/Los_Angeles", "Europe/Berlin", "Pacific/Auckland"];
    const LANGS = ["C", "en_US.UTF-8", "tr_TR.UTF-8", "ja_JP.UTF-8", "de_DE.UTF-8"];
    const snapshots: string[] = [];

    for (let i = 0; i < 5; i++) {
      const slot = join(tmpRoot, `cache-start-${i}`);
      const home = join(slot, "home");
      const cwd = i % 2 === 0 ? repoDir : spaceDir;
      mkdirSync(home, { recursive: true });
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: home,
        USERPROFILE: home,
        TMPDIR: slot,
        SIEVE_HOME: home,
        SIEVE_BIN: DIST_SIEVE,
        TZ: TZS[i]!,
        LANG: LANGS[i]!,
        LC_ALL: LANGS[i]!,
      };
      const child = spawn(DIST_SIEVE, ["mcp"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
      const replies = new Map<number, string>();
      const notes: string[] = [];
      let buf = "";
      child.stdout.on("data", (d) => {
        buf += String(d);
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line) as { id?: number; method?: string };
          if (m.id !== undefined) replies.set(m.id, line);
          else if (m.method) notes.push(m.method);
        }
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cache-probe", version: "1" } } })}\n`,
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      for (let t = 0; t < 100 && (!replies.has(1) || !replies.has(2)); t++) await Bun.sleep(25);
      await Bun.sleep(150);
      child.stdin.end();
      await new Promise<void>((res) => {
        child.once("exit", () => res());
        setTimeout(() => {
          try {
            child.kill();
          } catch {}
          res();
        }, 1500);
      });
      spawnSync(DIST_SIEVE, ["daemon", "stop"], { cwd, env, stdio: "ignore" });
      expect(replies.has(1)).toBe(true);
      expect(replies.has(2)).toBe(true);
      expect(notes).not.toContain("notifications/tools/list_changed");
      snapshots.push(`${replies.get(1)}|${replies.get(2)}`);
    }

    for (let i = 1; i < snapshots.length; i++) {
      expect(snapshots[i]).toBe(snapshots[0]);
    }
  }, 25_000);

  test("7-group functional suite + search adversarial probes pass all quality & zero-crash gates", async () => {
    const suite = await runBenchSuite({ runs: 1 });
    expect(suite.errors).toBe(0);
    expect(suite.quality_misses).toEqual([]);
    expect(suite.results.length).toBeGreaterThanOrEqual(24);

    const probes = await runSearchProbes();
    expect(probes.probe_failures).toEqual([]);
    expect(probes.heldout_recall_at_5).toBeGreaterThanOrEqual(0.7);
    expect(probes.passed).toBe(true);
  }, 180_000);
});
