/**
 * End-to-end regression for the MCP tools, against the compiled dist/sieve (run `bun run build`
 * first; skipped otherwise). Each connection is a real MCP client talking to `sieve mcp` over
 * stdio, as an agent does. All state lives in a fresh SIEVE_HOME, never the developer's.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { REPO } from "../../daemon/test/helpers.ts";

const SIEVE = join(REPO, "dist", "sieve");
const built = existsSync(SIEVE);
const d = built ? describe : describe.skip;

const EXPECTED_TOOLS = [
  "sieve_batch",
  "sieve_get",
  "sieve_index",
  "sieve_read",
  "sieve_recall",
  "sieve_remember",
  "sieve_resume",
  "sieve_run",
  "sieve_schema",
  "sieve_search",
  "sieve_stats",
];

// Built from pieces so this file holds no contiguous secret-shaped string.
const SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;

type Result = { content: { type: string; text: string }[]; isError?: boolean };

let home: string;
let project: string;

/** A new agent connection: its own `sieve mcp` process, sharing the daemon under `home`. */
async function connect(): Promise<Client> {
  const transport = new StdioClientTransport({
    command: SIEVE,
    args: ["mcp"],
    cwd: project,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "",
      SIEVE_HOME: home,
      SIEVE_BIN: SIEVE,
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "sieve-e2e", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

const text = (r: unknown) => (r as Result).content.map((c) => c.text).join("\n");
const idOf = (s: string) => s.match(/(?:archived |\[sieve )(s_[a-z0-9]+|j_[a-z0-9]+)/)?.[1];

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<Result> {
  return (await c.callTool({ name, arguments: args })) as Result;
}

const daemonPid = (): number => {
  const lock = join(home, "run", "sieved.lock");
  return existsSync(lock) ? Number(readFileSync(lock, "utf8")) : 0;
};

const alive = (pid: number): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Stop the daemon and wait until its process is gone, so its files are flushed. */
async function stopDaemon(): Promise<void> {
  const before = daemonPid();
  const p = Bun.spawn([SIEVE, "daemon", "stop"], {
    env: { ...process.env, SIEVE_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  await p.exited;
  for (let i = 0; i < 100 && alive(before); i++) await Bun.sleep(50);
}

/** Every regular file under a directory, for scanning what reached disk. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

let c1: Client;
let c2: Client;

d("MCP end-to-end (dist/sieve mcp)", () => {
  beforeAll(async () => {
    home = mkdtempSync("/tmp/sv-");
    project = mkdtempSync("/tmp/sv-p-");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(
      join(project, "src", "notes.txt"),
      Array.from({ length: 60 }, (_, i) => `note ${i + 1}: value ${i * 7}`).join("\n"),
    );
    c1 = await connect();
    c2 = await connect();
  }, 30_000);

  afterAll(async () => {
    await c1?.close();
    await c2?.close();
    await stopDaemon();
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  test("tools/list: exactly the 11 tools, each description under 400 chars", async () => {
    const { tools } = await c1.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
    for (const t of tools) expect(t.description?.length ?? 0).toBeLessThan(400);
  });

  test("every tool rejects an unknown field and names it", async () => {
    for (const name of EXPECTED_TOOLS) {
      const r = await call(c1, name, { bogusField: 1 }).catch((e: Error) => ({
        content: [{ type: "text", text: e.message }],
        isError: true,
      }));
      expect({ name, error: r.isError === true }).toEqual({ name, error: true });
      expect(text(r)).toContain("bogusField");
    }
  });

  test("sieve_run: large output is archived, sieve_get returns it byte-exact", async () => {
    const expected = `${Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ok`).join("\n")}\n`;
    const r = await call(c1, "sieve_run", {
      language: "shell",
      code: `seq 1 3000 | sed 's/$/ ok/; s/^/line /'`,
    });
    expect(r.isError).not.toBe(true);
    const id = idOf(text(r));
    expect(id).toBeDefined();
    const got = await call(c1, "sieve_get", { id: id! });
    expect(got.isError).not.toBe(true);
    expect(text(got)).toBe(expected);
  }, 60_000);

  test("sieve_get with a line range returns exactly those lines", async () => {
    const r = await call(c1, "sieve_run", {
      language: "shell",
      code: `seq 1 3000 | sed 's/^/line /'`,
    });
    const id = idOf(text(r))!;
    const got = await call(c1, "sieve_get", { id, lines: "2-3" });
    expect(got.isError).not.toBe(true);
    expect(
      text(got)
        .split("\n")
        .filter((l) => l.length > 0),
    ).toEqual(["line 2", "line 3"]);
  }, 60_000);

  test("sieve_run: the same command from two MCP connections in one folder gives byte-identical receipts", async () => {
    // The daemon keys session state by worktree, not by connection, so both connections share it.
    // Receipts are pure functions of output, so they must match byte for byte.
    const code = `seq 1 800 | sed 's/^/row /'`;
    const a = await call(c1, "sieve_run", { language: "shell", code });
    const b = await call(c2, "sieve_run", { language: "shell", code });
    expect(text(b)).toBe(text(a));
  }, 60_000);

  test("sieve_run: an error line in the dropped middle is lifted into the receipt", async () => {
    // 2000 lines, each ~80 bytes: big enough to be archived, with the error at line 1000.
    const pad = "x".repeat(60);
    const code = `i=1; while [ $i -le 2000 ]; do if [ $i -eq 1000 ]; then echo "ERROR: fixture exploded at step 1000" >&2; fi; echo "step $i ${pad}"; i=$((i+1)); done; exit 1`;
    const r = await call(c1, "sieve_run", { language: "shell", code });
    const receipt = text(r);
    expect(receipt).toContain("ERROR: fixture exploded at step 1000");
    expect(receipt).toContain("archived");
    // Proof the middle was actually dropped, so the lift is what kept the error.
    expect(receipt).not.toContain("step 1500 ");
    expect(receipt.length).toBeLessThan(20_000);
  }, 60_000);

  test("sieve_run: a raw secret never reaches a tool result; it is masked", async () => {
    const r = await call(c1, "sieve_run", {
      language: "shell",
      code: `i=0; while [ $i -lt 400 ]; do echo "filler $i"; i=$((i+1)); done; echo "token ${SECRET}"`,
    });
    const id = idOf(text(r));
    const expanded = id ? text(await call(c1, "sieve_get", { id })) : "";
    const all = text(r) + expanded;
    expect(all).not.toContain(SECRET);
    expect(all).toContain("<secret:");
  }, 60_000);

  test("sieve_run: the receipt names the isolation in force", async () => {
    const r = await call(c1, "sieve_run", { language: "shell", code: "echo neutral-probe" });
    expect(text(r)).toMatch(/isolation: (seatbelt|bwrap|none \([^)]+\))/);
    if (process.platform === "darwin") expect(text(r)).toContain("isolation: seatbelt");
  }, 60_000);

  test("sieve_search finds archived output; sieve_stats counts it", async () => {
    const hits = await call(c1, "sieve_search", { query: "row 799" });
    expect(hits.isError).not.toBe(true);
    expect(text(hits)).toMatch(/row 799/);
    const stats = await call(c1, "sieve_stats", {});
    expect(stats.isError).not.toBe(true);
    expect(text(stats)).toMatch(/archiv/i);
  }, 60_000);

  test("sieve_read: returns the file, and a second read is not a full repeat", async () => {
    const first = await call(c1, "sieve_read", { path: "src/notes.txt" });
    expect(first.isError).not.toBe(true);
    expect(text(first)).toContain("note 1: value 0");
    const second = await call(c1, "sieve_read", { path: "src/notes.txt" });
    expect(second.isError).not.toBe(true);
    expect(text(second).length).toBeLessThan(text(first).length);
  }, 60_000);

  test("sieve_read: a line range returns only that range", async () => {
    const r = await call(c1, "sieve_read", { path: "src/notes.txt", ranges: ["10-12"], full: true });
    expect(text(r)).toContain("note 10:");
    expect(text(r)).not.toContain("note 30:");
  }, 60_000);

  test("sieve_index: a local file is indexed and searchable", async () => {
    writeFileSync(join(project, "src", "runbook.md"), "# Runbook\n\nRotate the zebra cache every Tuesday.\n");
    const r = await call(c1, "sieve_index", { path: "src/runbook.md" });
    expect(r.isError).not.toBe(true);
    const found = await call(c1, "sieve_search", { query: "zebra cache" });
    expect(text(found)).toMatch(/zebra/i);
  }, 60_000);

  test("sieve_index: a URL is refused with web indexing off, and nothing is fetched", async () => {
    const r = await call(c1, "sieve_index", { url: "http://127.0.0.1:9/never" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Indexing a web page is off");
    expect(text(r)).toContain("nothing was fetched");
  }, 60_000);

  test("sieve_schema: says so when no trimmed definition exists (it serves only proxy-trimmed tools)", async () => {
    // The proxy trims tool descriptions only when enabled; with none trimmed, the answer is explicit.
    const r = await call(c1, "sieve_schema", { tool: "sieve_run" });
    expect(text(r)).toContain('No trimmed definition stored for "sieve_run"');
  }, 60_000);

  test("sieve_batch: runs both commands and reports each receipt", async () => {
    const r = await call(c1, "sieve_batch", {
      commands: ["echo alpha-output", "echo beta-output"],
      queries: ["which words were printed?"],
    });
    expect(r.isError).not.toBe(true);
    const ids = [...new Set(text(r).match(/s_[a-z0-9]+/g) ?? [])];
    expect(ids.length).toBeGreaterThanOrEqual(2);
    const outputs = await Promise.all(ids.map((id) => call(c1, "sieve_get", { id }).then(text)));
    expect(outputs.some((o) => o.includes("alpha-output"))).toBe(true);
    expect(outputs.some((o) => o.includes("beta-output"))).toBe(true);
  }, 60_000);

  test("sieve_remember refuses a credential, keeps a normal fact, and sieve_recall returns it", async () => {
    const refused = await call(c1, "sieve_remember", {
      subject: "deploy",
      predicate: "api key",
      object: SECRET,
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).not.toContain(SECRET);

    const kept = await call(c1, "sieve_remember", {
      subject: "api server",
      predicate: "test command",
      object: "bun test",
    });
    expect(kept.isError).not.toBe(true);
    const recalled = await call(c1, "sieve_recall", { subject: "api server" });
    expect(recalled.isError).not.toBe(true);
    expect(text(recalled)).toContain("bun test");
  }, 60_000);

  test("sieve_resume: with no hook session it says so rather than inventing one", async () => {
    // Session state comes from the agent's hooks; a bare MCP client has none.
    const r = await call(c1, "sieve_resume", {});
    expect(r.isError).not.toBe(true);
    expect(text(r)).toBe("No active session is known for this folder yet; nothing to resume.");
  }, 60_000);

  test("reconnect: after the daemon stops mid-session, the next call restarts it and old archives still expand", async () => {
    const r = await call(c1, "sieve_run", {
      language: "shell",
      code: `seq 1 2000 | sed 's/^/keep /'`,
    });
    const id = idOf(text(r))!;
    const before = await call(c1, "sieve_get", { id });
    const oldPid = daemonPid();
    expect(alive(oldPid)).toBe(true);

    await stopDaemon();
    expect(alive(oldPid)).toBe(false);

    // A 20 s per-call cap: a stale socket must fail this test quickly and visibly, not hang for 60 s.
    const stats = await c1.callTool({ name: "sieve_stats", arguments: {} }, undefined, { timeout: 20_000 });
    expect(stats.isError).not.toBe(true);
    expect(text(stats)).toMatch(/archiv/i);
    const newPid = daemonPid();
    expect(newPid).not.toBe(oldPid);
    expect(alive(newPid)).toBe(true);

    const after = await call(c1, "sieve_get", { id });
    expect(text(after)).toBe(text(before));
  }, 60_000);

  test("no raw secret reaches disk under SIEVE_HOME once the daemon has flushed", async () => {
    // The secret was passed in a run's code and its output; it must not persist unmasked.
    // A fresh connection: the reconnect test may have left c1 on a stale socket.
    const fresh = await connect();
    try {
      await call(fresh, "sieve_run", {
        language: "shell",
        code: `echo "persisted ${SECRET}"`,
      });
    } finally {
      await fresh.close();
    }
    await stopDaemon();
    const hits = filesUnder(home).filter((f) => readFileSync(f).includes(SECRET));
    expect(hits).toEqual([]);
  }, 60_000);

  test("sieve_run background: returns a j_ handle; sieve_get shows it running, then its result", async () => {
    const c = await connect();
    try {
      const r = await call(c, "sieve_run", {
        language: "shell",
        code: "sleep 1; echo background-finished",
        background: true,
      });
      expect(r.isError).not.toBe(true);
      const id = text(r).match(/j_[a-z2-7]+/)?.[0];
      expect(id).toBeDefined();
      expect(text(await call(c, "sieve_get", { id: id! }))).toContain("still running");
      let done = "";
      for (let i = 0; i < 50 && (done === "" || done.includes("still running")); i++) {
        await Bun.sleep(100);
        done = text(await call(c, "sieve_get", { id: id! }));
      }
      expect(done).toContain("background-finished");
      expect(done).not.toContain("still running");
      const unknown = await call(c, "sieve_get", { id: "j_zzzzzzzz" });
      expect(unknown.isError).toBe(true);
      expect(text(unknown)).toContain("No background run j_zzzzzzzz");
    } finally {
      await c.close();
    }
  }, 60_000);

  test("sieve_schema: a tool the proxy trimmed comes back in full", async () => {
    // A fake provider, and `sieve proxy` in front of it, both sharing this SIEVE_HOME.
    const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({}) });
    const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = free.port;
    free.stop(true);
    writeFileSync(
      join(home, "config.toml"),
      `[proxy]\nanthropic_upstream = "http://127.0.0.1:${upstream.port}"\n`,
    );
    const proxy = Bun.spawn([SIEVE, "proxy", "--port", String(port)], {
      env: { ...process.env, SIEVE_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const description = "Searches the widget catalogue by name and tag. ".repeat(80);
    try {
      const reader = proxy.stdout.getReader();
      let banner = "";
      while (!banner.includes("Sieve proxy on")) {
        const { value, done } = await reader.read();
        if (done) break;
        banner += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      expect(banner).toContain("Sieve proxy on");
      const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "test-key" },
        body: JSON.stringify({
          model: "claude-x",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ name: "widget_search", description, input_schema: { type: "object", properties: {} } }],
        }),
      });
      expect(res.status).toBe(200);
      const c = await connect();
      try {
        let got = "";
        for (let i = 0; i < 20 && !got.includes(description.trim()); i++) {
          got = text(await call(c, "sieve_schema", { tool: "widget_search" }));
          if (!got.includes(description.trim())) await Bun.sleep(100);
        }
        expect(JSON.parse(got).description).toBe(description);
        const missing = text(await call(c, "sieve_schema", { tool: "nope" }));
        expect(missing).toContain('No trimmed definition stored for "nope"');
        expect(missing).toContain("widget_search"); // it lists the ones it does have
      } finally {
        await c.close();
      }
    } finally {
      proxy.kill();
      await proxy.exited;
      upstream.stop(true);
      rmSync(join(home, "config.toml"), { force: true });
    }
  }, 60_000);

  test("sieve_resume: after real Claude Code hooks, it returns the session's goal, error and todos", async () => {
    const shim = join(REPO, "dist", "sieve-hook");
    const session = "e2e-resume";
    const hook = async (event: string, extra: Record<string, unknown>) => {
      const p = Bun.spawn([shim, "claude-code", event], {
        stdin: Buffer.from(
          JSON.stringify({ session_id: session, cwd: project, hook_event_name: event, ...extra }),
        ),
        env: { ...process.env, SIEVE_HOME: home, SIEVE_BIN: SIEVE, SIEVE_HOOK_TIMEOUT_MS: "2000" },
        stdout: "pipe",
        stderr: "pipe",
      });
      await new Response(p.stdout).text();
      expect(await p.exited).toBe(0);
    };
    await hook("SessionStart", { source: "startup" });
    await Bun.sleep(300); // a cold daemon answers the first hook late; the next ones must land
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "make the zanzibar parser accept empty input" });
    // A non-zero exit reaches Claude Code's hooks as PostToolUseFailure, with the output in `error` (ADR 0033).
    await hook("PostToolUseFailure", {
      tool_name: "Bash",
      tool_input: { command: "bun test parser" },
      error:
        "Exit code 1\nFAIL src/parser.test.ts\nTypeError: Cannot read properties of undefined (reading 'kind')\n    at parseZanzibar (src/parser.ts:41:7)",
    });
    await hook("PostToolUse", {
      tool_name: "TodoWrite",
      tool_input: {
        todos: [{ content: "Handle empty zanzibar input", status: "in_progress", activeForm: "x" }],
      },
      tool_response: {},
    });
    await hook("Stop", {});

    const c = await connect();
    try {
      let s = "";
      for (let i = 0; i < 20 && !s.includes("[sieve state]"); i++) {
        s = text(await call(c, "sieve_resume", {}));
        if (!s.includes("[sieve state]")) await Bun.sleep(100);
      }
      expect(s).toContain("[sieve state]");
      expect(s).toContain("make the zanzibar parser accept empty input");
      expect(s).toContain("[in progress] Handle empty zanzibar input");
      expect(s).toMatch(/open errors?/);
      const row = await call(c, "sieve_resume", { seq: 1 });
      expect(row.isError).not.toBe(true);
      expect(text(row)).toContain("#1");
      const none = await call(c, "sieve_resume", { seq: 999 });
      expect(none.isError).toBe(true);
    } finally {
      await c.close();
    }
  }, 60_000);
});
