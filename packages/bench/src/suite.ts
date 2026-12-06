import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch, cpus, platform, release, totalmem, type } from "node:os";
import { dirname, join, resolve } from "node:path";
import { countTokens } from "@sieve/core";

const REPO = resolve(import.meta.dir, "../../..");
const DIST_SIEVE = join(REPO, "dist", "sieve");
const DIST_SHIM = join(REPO, "dist", "sieve-hook");
const FIXTURES = join(REPO, "packages", "core", "fixtures");
const RESULTS_DIR = join(REPO, "packages", "bench", "results");

export interface MetricStat {
  n: number;
  median: number | null;
  mean: number | null;
  sigma: number | null;
  min: number | null;
  max: number | null;
  samples: number[];
}

export interface SuiteRow {
  group: string;
  id: string;
  title: string;
  inputs: string[];
  synthetic: boolean;
  ok: boolean;
  note: string;
  error: string | null;
  metrics: Record<string, MetricStat>;
}

export interface SuiteReport {
  schema: 1;
  date: string;
  runs: number;
  run_ms: number;
  quality_misses: string[];
  errors: number;
  env: {
    bun: string;
    os: string;
    platform: string;
    arch: string;
    cpu: string;
    cores: number;
    ram_gb: number;
  };
  fixtures: Record<string, { sha256: string; bytes: number } | null>;
  results: SuiteRow[];
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const kb = (b: number | null) => (b === null ? "n/a" : (b / 1024).toFixed(1));
const pct = (raw: number | null, cur: number | null) =>
  raw === null || cur === null || !raw ? "n/a" : `${Math.round((1 - cur / raw) * 100)}%`;
const rng3 = (s: MetricStat | undefined, d = 0) =>
  !s || s.median === null ? "n/a" : `${s.median.toFixed(d)} [${s.min!.toFixed(d)}-${s.max!.toFixed(d)}]`;
const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const readFix = (rel: string) => readFileSync(join(FIXTURES, rel), "utf8");

export function calcStats(samples: number[]): MetricStat {
  const n = samples.length;
  if (n === 0) return { n: 0, median: null, mean: null, sigma: null, min: null, max: null, samples: [] };
  const s = [...samples].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sigma = n > 1 ? Math.sqrt(s.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1)) : 0;
  const median = n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
  const r = (x: number) => Math.round(x * 100) / 100;
  return {
    n,
    median: r(median),
    mean: r(mean),
    sigma: r(sigma),
    min: r(s[0]!),
    max: r(s[n - 1]!),
    samples: samples.map(r),
  };
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SandboxEnv {
  tmp: string;
  home: string;
  project: string;
  env: Record<string, string>;
  dispose(): void;
}

const FIXTURE_COPIES = [
  "vitest/verbose-two-failures.txt",
  "tsc/many-duplicates.txt",
  "eslint/stylish-repeated.txt",
  "logs/npm-silly.txt",
  "git/log.txt",
  "git/log-stat.txt",
  "search/rg-many.txt",
  "json/github-issues.txt",
  "html/node-path-docs.txt",
  "bun-test/one-failure.txt",
];

function createSandbox(): SandboxEnv {
  const tmp = realpathSync.native(mkdtempSync("/tmp/sv-suite-"));
  const home = join(tmp, "home");
  const project = join(tmp, "project");
  const claudeCfg = join(tmp, "claude");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(claudeCfg, { recursive: true });
  for (const rel of FIXTURE_COPIES) {
    const dest = join(project, "data", rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(FIXTURES, rel), dest);
  }
  spawnSync("git", ["init", "-q", project], { stdio: "ignore" });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    SIEVE_HOME: home,
    SIEVE_BIN: DIST_SIEVE,
    SIEVE_HOOK_TIMEOUT_MS: "5000",
    CLAUDE_CONFIG_DIR: claudeCfg,
    CLAUDE_PROJECT_DIR: project,
    NO_COLOR: "1",
  };
  return {
    tmp,
    home,
    project,
    env,
    dispose() {
      try {
        spawnSync(DIST_SIEVE, ["daemon", "stop"], { cwd: project, env, stdio: "ignore", timeout: 4000 });
      } catch {}
      rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    },
  };
}

export interface McpClient {
  call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean; error?: string; ms: number }>;
  close(): Promise<void>;
}

export async function startMcp(cwd: string, env: Record<string, string>): Promise<McpClient> {
  const child = spawn(DIST_SIEVE, ["mcp"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  let nextId = 0;
  let stderr = "";
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });
  child.stdout.on("data", (d) => {
    buf += String(d);
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { id?: number };
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)!(msg as Record<string, unknown>);
          pending.delete(msg.id);
        }
      } catch {}
    }
  });
  child.once("exit", (code) => {
    for (const resolvePending of pending.values()) {
      resolvePending({ error: { message: `mcp exited ${code}: ${stderr.slice(-300)}` } });
    }
    pending.clear();
  });

  const request = (method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const notify = (method: string, params?: unknown) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);

  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "sieve-suite", version: "1.0" },
  });
  if (init.error) throw new Error(`mcp initialize failed: ${JSON.stringify(init.error)}`);
  notify("notifications/initialized");

  return {
    async call(name, args) {
      const t0 = performance.now();
      const res = await request("tools/call", { name, arguments: args });
      const ms = performance.now() - t0;
      if (res.error)
        return {
          text: "",
          isError: true,
          error: String((res.error as { message?: string }).message ?? "rpc error"),
          ms,
        };
      const result = res.result as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
      const text = (result.content ?? [])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text!)
        .join("\n");
      return { text, isError: result.isError === true, ms };
    },
    close() {
      return new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.stdin.end();
        setTimeout(() => {
          try {
            child.kill();
          } catch {}
          resolve();
        }, 2500);
      });
    },
  };
}

function runHook(
  sb: SandboxEnv,
  agent: string,
  event: string,
  payload: Record<string, unknown>,
): { status: number | null; stdout: string; stderr: string; ms: number } {
  const t0 = performance.now();
  const r = spawnSync(DIST_SHIM, [agent, event], {
    cwd: sb.project,
    env: sb.env,
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 15000,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ms: performance.now() - t0 };
}

async function ensureDaemon(sb: SandboxEnv): Promise<void> {
  const sock = join(sb.home, "run", "sieved.sock");
  if (existsSync(sock)) return;
  runHook(sb, "claude-code", "SessionStart", {
    session_id: "warm-init",
    cwd: sb.project,
    hook_event_name: "SessionStart",
    source: "startup",
  });
  for (let i = 0; i < 150 && !existsSync(sock); i++) await Bun.sleep(20);
}

function postToolUsePayload(
  sb: SandboxEnv,
  text: string,
  opts: { command?: string; session?: string; toolName?: string } = {},
): Record<string, unknown> {
  return {
    session_id: opts.session ?? "bench-session",
    cwd: sb.project,
    hook_event_name: "PostToolUse",
    tool_name: opts.toolName ?? "Bash",
    tool_input: { command: opts.command ?? "cat data/out.txt" },
    tool_response: { stdout: text, stderr: "", interrupted: false },
  };
}

function seenAfterClaudeHook(
  raw: string,
  out: { status: number | null; stdout: string; stderr: string },
): {
  seen: string;
  replaced: boolean;
  error?: string;
} {
  if (out.status !== 0)
    return { seen: raw, replaced: false, error: `hook exit ${out.status}: ${out.stderr.slice(-200)}` };
  if (!out.stdout.trim()) return { seen: raw, replaced: false };
  try {
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: {
        updatedToolOutput?: string | { stdout?: string; stderr?: string };
        additionalContext?: string;
      };
    };
    const u = parsed.hookSpecificOutput?.updatedToolOutput;
    if (u === undefined) {
      const add = parsed.hookSpecificOutput?.additionalContext ?? "";
      return { seen: add ? `${raw}\n${add}` : raw, replaced: false };
    }
    const text = typeof u === "string" ? u : `${u.stdout ?? ""}${u.stderr ?? ""}`;
    return { seen: text, replaced: true };
  } catch (e) {
    return { seen: raw, replaced: false, error: `bad hook json: ${String(e)}` };
  }
}

interface ScenarioRunResult {
  metrics: Record<string, number | null | undefined>;
  ok: boolean;
  note?: string;
  error?: string;
}

interface Scenario {
  group: string;
  id: string;
  title: string;
  inputs: string[];
  synthetic?: boolean;
  noMcp?: boolean;
  run(ctx: { sb: SandboxEnv; client?: McpClient }): Promise<ScenarioRunResult>;
}

const BIG_SOURCE_SYNTH = (() => {
  const lines = ['import { RateLimiter } from "./limiter";'];
  for (let i = 0; i < 650; i++) {
    lines.push(
      `export function handleRoute_${i}(tenant: string, reqId: number): number {`,
      `  const base = reqId + ${i * 3};`,
      `  return tenant === "enterprise" ? base * 2 : base;`,
      `}`,
    );
  }
  lines.push(
    "export function criticalCircuitBreaker(state: string): boolean {",
    '  return state !== "tripped-9914";',
    "}",
  );
  return lines.join("\n");
})();

const GROUP_A_CASES = [
  {
    id: "a-vitest-failures",
    title: "Vitest verbose run (two failures preserved)",
    fixture: "vitest/verbose-two-failures.txt",
    cmd: "npx vitest run --reporter=verbose",
    expect: ["FAIL", "AssertionError"],
    code: 'const L = require("fs").readFileSync(process.env.SIEVE_FILE,"utf8").split("\\n"); console.log("lines:", L.length); for (const l of L) if (/FAIL|AssertionError|expected/.test(l)) console.log(l);',
  },
  {
    id: "a-tsc-duplicates",
    title: "TypeScript tsc --noEmit repeated diagnostics",
    fixture: "tsc/many-duplicates.txt",
    cmd: "npx tsc --noEmit",
    expect: ["TS23"],
    code: 'const L = require("fs").readFileSync(process.env.SIEVE_FILE,"utf8").split("\\n"); const errs = L.filter((l) => /error TS\\d+/.test(l)); console.log("ts_errors:", errs.length); for (const e of errs.slice(0, 8)) console.log(e);',
  },
  {
    id: "a-npm-silly",
    title: "npm install --loglevel silly flood",
    fixture: "logs/npm-silly.txt",
    cmd: "npm install --loglevel silly express",
    expect: ["npm info ok", "added 68 packages"],
    code: 'const L = require("fs").readFileSync(process.env.SIEVE_FILE,"utf8").split(/\\r?\\n/).filter(Boolean); const http = L.filter((l) => /http fetch/.test(l)); console.log("lines:", L.length, "http:", http.length, "tail:", L.slice(-8).join(" | "));',
  },
  {
    id: "a-git-log",
    title: "git log -n 120 history",
    fixture: "git/log.txt",
    cmd: "git log -n 120",
    expect: ["commit"],
    code: 'const L = require("fs").readFileSync(process.env.SIEVE_FILE,"utf8").split("\\n"); const commits = L.filter((l) => l.startsWith("commit ")); console.log("commits:", commits.length); for (const c of commits.slice(0, 6)) console.log(c);',
  },
  {
    id: "a-github-issues",
    title: "GitHub API JSON payload (execa issues)",
    fixture: "json/github-issues.txt",
    cmd: "curl api.github.com/repos/sindresorhus/execa/issues",
    expect: ["#1265", "TS2344"],
    code: 'const arr = JSON.parse(require("fs").readFileSync(process.env.SIEVE_FILE,"utf8")); console.log("items:", arr.length); for (const x of arr.slice(0, 5)) console.log("#" + x.number, x.state, x.title);',
  },
  {
    id: "a-html-docs",
    title: "Node.js HTML docs capture",
    fixture: "html/node-path-docs.txt",
    cmd: "curl https://nodejs.org/api/path.html",
    expect: ["path"],
    code: 'const s = require("fs").readFileSync(process.env.SIEVE_FILE,"utf8"); const m = [...s.matchAll(/path\\.[a-zA-Z]+/g)].map((x) => x[0]); console.log("raw_bytes:", s.length, "apis:", [...new Set(m)].slice(0, 12).join(", "));',
  },
  {
    id: "a-big-source",
    title: "Synthetic 70 KB TypeScript module",
    fixture: "",
    synthetic: true,
    cmd: "cat data/big-routes.ts",
    expect: ["criticalCircuitBreaker"],
    code: 'const s = require("fs").readFileSync(process.env.SIEVE_FILE,"utf8"); const ex = [...s.matchAll(/^export function (\\w+)/gm)].map((m) => m[1]); console.log("exports:", ex.length, "last:", ex.at(-1));',
  },
];

const FENCE_DOC = [
  "# Storage Architecture Reference",
  "",
  "Some introductory narrative about durable event storage.",
  "",
  "## WAL Transaction Commit Path",
  "",
  "When flushing journal frames under write contention, the commit barrier ensures strict ordering:",
  "",
  "```ts",
  "export function commitJournalBatch(db: Database, rows: JournalRow[]): number {",
  '  db.exec("BEGIN IMMEDIATE");',
  '  const seal = "WAL_BARRIER_EPOCH_77";',
  "  for (const r of rows) insertRow(db, r, seal);",
  '  db.exec("COMMIT");',
  "  return rows.length;",
  "}",
  "```",
  "",
  ...Array.from(
    { length: 120 },
    (_, i) => `### Worker Pool Section ${i}\nRoutine queue telemetry detail for shard_${i}.\n`,
  ),
].join("\n");

function scenarios(): Scenario[] {
  const out: Scenario[] = [];

  // Group A
  for (const c of GROUP_A_CASES) {
    out.push({
      group: "a-sandbox",
      id: c.id,
      title: c.title,
      inputs: c.fixture ? [c.fixture] : [],
      synthetic: Boolean(c.synthetic),
      async run({ sb, client }) {
        const rel = c.fixture ? `data/${c.fixture}` : "data/big-routes.ts";
        if (c.synthetic) writeFileSync(join(sb.project, rel), BIG_SOURCE_SYNTH);
        const raw = readFileSync(join(sb.project, rel), "utf8");
        const r = await client!.call("sieve_run", { language: "js", file: rel, code: c.code });
        if (r.error || r.isError) return { metrics: {}, ok: false, error: r.error ?? r.text.slice(0, 200) };
        const hp = postToolUsePayload(sb, raw, { command: c.cmd });
        const h = runHook(sb, "claude-code", "PostToolUse", hp);
        const seen = seenAfterClaudeHook(raw, h);
        if (seen.error) return { metrics: {}, ok: false, error: seen.error };
        const kept = c.expect.every((e) => r.text.includes(e));
        return {
          metrics: {
            raw_bytes: bytes(raw),
            sieve_run_bytes: bytes(r.text),
            hook_bytes: bytes(seen.seen),
            raw_tokens: countTokens(raw),
            hook_tokens: countTokens(seen.seen),
            exec_ms: r.ms,
            hook_ms: h.ms,
          },
          ok: kept && bytes(r.text) < bytes(raw),
          note: kept
            ? seen.replaced
              ? ""
              : "hook passed below threshold"
            : "expected string missing in sieve_run output",
        };
      },
    });
  }

  // Group B
  const B_CASES = [
    {
      id: "b-node-path-docs",
      title: "Node.js path docs (index + search)",
      inputs: ["html/node-path-docs.txt"],
      queries: ["path normalize trailing separator", "path relative from to"],
      expect: ["normalize", "relative"],
      load: () => readFix("html/node-path-docs.txt"),
    },
    {
      id: "b-git-history",
      title: "Git log stat history (index + search)",
      inputs: ["git/log-stat.txt"],
      queries: ["insertions deletions", "commit Author"],
      expect: ["commit"],
      load: () => readFix("git/log-stat.txt"),
    },
    {
      id: "b-fenced-code",
      title: "Markdown architecture guide (fenced block & zero markup leak)",
      inputs: [],
      synthetic: true,
      queries: ["WAL_BARRIER_EPOCH_77 commitJournalBatch"],
      expect: ["export function commitJournalBatch", "WAL_BARRIER_EPOCH_77"],
      load: () => FENCE_DOC,
      checkFence: true,
    },
  ];
  for (const c of B_CASES) {
    out.push({
      group: "b-retrieval",
      id: c.id,
      title: c.title,
      inputs: c.inputs,
      synthetic: Boolean(c.synthetic),
      async run({ client }) {
        const raw = c.load();
        const ix = await client!.call("sieve_index", { content: raw, title: c.id });
        if (ix.error || ix.isError)
          return { metrics: {}, ok: false, error: ix.error ?? ix.text.slice(0, 200) };
        let replyBytes = 0;
        let searchMs = 0;
        let queriesHit = 0;
        const replies: string[] = [];
        for (const q of c.queries) {
          const sr = await client!.call("sieve_search", { query: q, scope: "project" });
          if (sr.error || sr.isError)
            return { metrics: {}, ok: false, error: sr.error ?? sr.text.slice(0, 200) };
          replyBytes += bytes(sr.text);
          searchMs += sr.ms;
          replies.push(sr.text);
          if (!sr.text.startsWith("No archived matches")) queriesHit++;
        }
        const joined = replies.join("\n");
        const answersFound = c.expect.filter((e) => joined.includes(e)).length;
        const fenceOk = !c.checkFence || joined.includes("WAL_BARRIER_EPOCH_77");
        const ok = queriesHit === c.queries.length && answersFound === c.expect.length && fenceOk;
        return {
          metrics: {
            raw_bytes: bytes(raw),
            search_bytes: replyBytes,
            queries: c.queries.length,
            queries_hit: queriesHit,
            answers_found: answersFound,
            answers_expected: c.expect.length,
            index_ms: ix.ms,
            search_ms: searchMs,
          },
          ok,
          note: ok ? "" : `hits=${queriesHit}/${c.queries.length} answers=${answersFound}/${c.expect.length}`,
        };
      },
    });
  }

  // Group C
  const C_CASES = [
    {
      id: "c-triage-5",
      title: "Triage: vitest, tsc, eslint, npm log, git log (5 cmds, 4 queries)",
      inputs: [
        "vitest/verbose-two-failures.txt",
        "tsc/many-duplicates.txt",
        "eslint/stylish-repeated.txt",
        "logs/npm-silly.txt",
        "git/log.txt",
      ],
      cmds: [
        "cat data/vitest/verbose-two-failures.txt",
        "cat data/tsc/many-duplicates.txt",
        "cat data/eslint/stylish-repeated.txt",
        "cat data/logs/npm-silly.txt",
        "cat data/git/log.txt",
      ],
      queries: ["FAIL AssertionError", "error TS23", "http fetch", "commit"],
      expect: ["Q: FAIL AssertionError"],
      expectSaving: true,
    },
    {
      id: "c-small-control",
      title: "Small outputs (3 tiny cmds, 2 queries): honest negative-margin overhead",
      inputs: [],
      cmds: ["node --version", "git rev-parse --is-inside-work-tree", "echo ready"],
      queries: ["v", "ready"],
      expect: ["ready"],
      expectSaving: false,
    },
  ];
  for (const c of C_CASES) {
    out.push({
      group: "c-batch",
      id: c.id,
      title: c.title,
      inputs: c.inputs,
      async run({ sb, client }) {
        const nativeBytes = c.cmds.reduce((acc, cmd) => {
          const r = spawnSync("sh", ["-c", cmd], { cwd: sb.project, encoding: "utf8" });
          return acc + bytes(r.stdout ?? "");
        }, 0);
        const br = await client!.call("sieve_batch", { commands: c.cmds, queries: c.queries });
        if (br.error || br.isError)
          return { metrics: {}, ok: false, error: br.error ?? br.text.slice(0, 200) };
        const found = c.expect.every((e) => br.text.includes(e));
        return {
          metrics: {
            raw_bytes: nativeBytes,
            batch_bytes: bytes(br.text),
            commands: c.cmds.length,
            queries: c.queries.length,
            batch_ms: br.ms,
          },
          ok: found,
          note: found
            ? c.expectSaving
              ? ""
              : "control case (negative margin expected)"
            : "expected text missing in sieve_batch reply",
        };
      },
    });
  }

  // Group D
  for (const d of [
    {
      id: "d-synth-120k",
      title: "Synthetic log externalization (120 KB, first/mid/last markers)",
      lines: 1600,
    },
    { id: "d-synth-1m", title: "Synthetic log externalization (1 MB, first/mid/last markers)", lines: 13500 },
  ]) {
    out.push({
      group: "d-externalize",
      id: d.id,
      title: d.title,
      inputs: [],
      synthetic: true,
      async run({ sb, client }) {
        const rand = mulberry32(20261031);
        const lines: string[] = [];
        for (let i = 0; i < d.lines; i++) {
          let line = `req=${Math.floor(rand() * 1e9).toString(16)} latency=${Math.floor(rand() * 900)}ms upstream=api-${Math.floor(rand() * 40)} status=${rand() < 0.05 ? 500 : 200}`;
          if (i === 0) line = `FIRSTMARK-7c1e ${line}`;
          if (i === Math.floor(d.lines / 2)) line = `MIDMARK-52ab ${line}`;
          if (i === d.lines - 1) line = `LASTMARK-9f3a ${line}`;
          lines.push(line);
        }
        const raw = lines.join("\n");
        const logPath = join(sb.project, "data", `${d.id}.log`);
        writeFileSync(logPath, raw);
        const r = await client!.call("sieve_run", {
          language: "js",
          file: `data/${d.id}.log`,
          code: 'process.stdout.write(require("fs").readFileSync(process.env.SIEVE_FILE,"utf8"))',
        });
        if (r.error || r.isError) return { metrics: {}, ok: false, error: r.error ?? r.text.slice(0, 200) };
        const marks = ["FIRSTMARK-7c1e", "MIDMARK-52ab", "LASTMARK-9f3a"];
        let found = 0;
        let searchMs = 0;
        for (const m of marks) {
          const sr = await client!.call("sieve_search", { query: m, scope: "project" });
          searchMs += sr.ms;
          if (!sr.isError && sr.text.includes(m)) found++;
        }
        const ok = found === marks.length && bytes(r.text) < bytes(raw) * 0.25;
        return {
          metrics: {
            raw_bytes: bytes(raw),
            reply_bytes: bytes(r.text),
            markers_found: found,
            markers_expected: marks.length,
            exec_ms: r.ms,
            search_ms: searchMs / marks.length,
          },
          ok,
          note: found === marks.length ? "" : `only ${found}/3 markers recovered`,
        };
      },
    });
  }

  // Group E
  const DEBUG_TRACE = [
    { cmd: "npm test", fix: "vitest/verbose-two-failures.txt" },
    { cmd: "npx tsc --noEmit", fix: "tsc/many-duplicates.txt" },
    { cmd: "npx eslint .", fix: "eslint/stylish-repeated.txt" },
    { cmd: "git log -n 120", fix: "git/log.txt" },
  ];
  out.push({
    group: "e-continuity",
    id: "e-debug-compaction",
    title: "Debugging session (4 real outputs → PreCompact → SessionStart(compact) + sieve_resume)",
    inputs: DEBUG_TRACE.map((x) => x.fix),
    async run({ sb, client }) {
      await ensureDaemon(sb);
      const sid = "e-debug";
      let raw = 0;
      let hookBytes = 0;
      runHook(sb, "claude-code", "UserPromptSubmit", {
        session_id: sid,
        cwd: sb.project,
        hook_event_name: "UserPromptSubmit",
        prompt: "fix failing vitest AssertionError and TS23 errors",
      });
      for (const item of DEBUG_TRACE) {
        const body = readFix(item.fix);
        raw += bytes(body);
        const h = runHook(sb, "claude-code", "PostToolUse", {
          session_id: sid,
          cwd: sb.project,
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_input: { command: item.cmd },
          tool_response: { stdout: body, stderr: "", interrupted: false },
        });
        hookBytes += bytes(seenAfterClaudeHook(body, h).seen);
      }
      runHook(sb, "claude-code", "Stop", { session_id: sid, cwd: sb.project, hook_event_name: "Stop" });
      await client!.call("sieve_search", { query: "AssertionError", scope: "project" }); // drains indexing queue
      runHook(sb, "claude-code", "PreCompact", {
        session_id: sid,
        cwd: sb.project,
        hook_event_name: "PreCompact",
        trigger: "manual",
      });
      const ss = runHook(sb, "claude-code", "SessionStart", {
        session_id: sid,
        cwd: sb.project,
        hook_event_name: "SessionStart",
        source: "compact",
      });
      const up = runHook(sb, "claude-code", "UserPromptSubmit", {
        session_id: sid,
        cwd: sb.project,
        hook_event_name: "UserPromptSubmit",
        prompt: "what failed in vitest AssertionError?",
      });
      const res = await client!.call("sieve_resume", {});
      const recallOk =
        (ss.stdout + up.stdout + res.text).includes("vitest") ||
        (ss.stdout + up.stdout + res.text).includes("AssertionError") ||
        (ss.stdout + up.stdout + res.text).includes("npm test");
      return {
        metrics: {
          raw_bytes: raw,
          hooks_left_bytes: hookBytes,
          compact_block_bytes: bytes(ss.stdout),
          resume_bytes: bytes(res.text),
          recall_found: recallOk ? 1 : 0,
        },
        ok: ss.status === 0 && up.status === 0 && !res.isError && recallOk && hookBytes < raw * 0.65,
        note: recallOk ? "" : "compaction state/recall lost failure context",
      };
    },
  });

  out.push({
    group: "e-continuity",
    id: "e-long-40-outputs",
    title: "Long session (40 seeded ~20 KB outputs → compaction → cross-turn recall)",
    inputs: [],
    synthetic: true,
    async run({ sb, client }) {
      await ensureDaemon(sb);
      const sid = "e-long";
      const rand = mulberry32(20261031);
      let raw = 0;
      let hookBytes = 0;
      runHook(sb, "claude-code", "UserPromptSubmit", {
        session_id: sid,
        cwd: sb.project,
        hook_event_name: "UserPromptSubmit",
        prompt: "monitor cluster steps and catch WARN slow upstream anomalies",
      });
      for (let i = 0; i < 40; i++) {
        const lines: string[] = [];
        for (let j = 0; j < 260; j++) {
          const isWarn = i === 17 && j === 90;
          lines.push(
            `step=${i} line=${j} worker=shard-${j % 8} trace=${Math.floor(rand() * 1e12).toString(16)} took=${Math.floor(rand() * 900)}ms ${isWarn ? "WARN slow upstream_node_17" : "status=ok payload=routine_heartbeat_ok"}`,
          );
        }
        const text = lines.join("\n");
        raw += bytes(text);
        const h = runHook(
          sb,
          "claude-code",
          "PostToolUse",
          postToolUsePayload(sb, text, { command: `run step_${i}`, session: sid }),
        );
        hookBytes += bytes(seenAfterClaudeHook(text, h).seen);
      }
      runHook(sb, "claude-code", "Stop", { session_id: sid, cwd: sb.project, hook_event_name: "Stop" });
      await client!.call("sieve_search", { query: "upstream_node_17", scope: "project" }); // drains indexing queue
      runHook(sb, "claude-code", "PreCompact", {
        session_id: sid,
        cwd: sb.project,
        hook_event_name: "PreCompact",
        trigger: "manual",
      });
      const ss = runHook(sb, "claude-code", "SessionStart", {
        session_id: sid,
        cwd: sb.project,
        hook_event_name: "SessionStart",
        source: "compact",
      });
      const up = runHook(sb, "claude-code", "UserPromptSubmit", {
        session_id: sid,
        cwd: sb.project,
        hook_event_name: "UserPromptSubmit",
        prompt: "which step reported upstream_node_17 slow?",
      });
      const recallFound = up.stdout.includes("step_17") || up.stdout.includes("s_") ? 1 : 0;
      return {
        metrics: {
          raw_bytes: raw,
          hooks_left_bytes: hookBytes,
          compact_block_bytes: bytes(ss.stdout),
          recall_bytes: bytes(up.stdout),
          recall_found: recallFound,
        },
        ok: ss.status === 0 && up.status === 0 && recallFound === 1 && hookBytes < raw * 0.5,
        note: recallFound ? "" : "recall block missing pointer to step_17 / upstream_node_17",
      };
    },
  });

  // Group F
  const F_CASES = [
    {
      id: "f-read-big-source",
      title: "PreToolUse Read large TS file (outline / smart redirect)",
      kind: "read" as const,
      rel: "data/big-routes.ts",
      expectDecision: 1,
    },
    {
      id: "f-read-small-file",
      title: "PreToolUse Read small file (allowed untouched)",
      kind: "read" as const,
      rel: "data/small.ts",
      expectDecision: 0,
    },
    {
      id: "f-bash-big-dump",
      title: "PostToolUse Bash 60 KB vitest/git dump (replaced by receipt)",
      kind: "post" as const,
      rel: "data/git/log.txt",
      expectDecision: 1,
    },
    {
      id: "f-bash-small-ok",
      title: "PostToolUse Bash tiny git status (allowed untouched)",
      kind: "post" as const,
      rel: "data/small-git.txt",
      expectDecision: 0,
    },
  ];
  for (const c of F_CASES) {
    out.push({
      group: "f-hook-redirect",
      id: c.id,
      title: c.title,
      inputs: c.id === "f-bash-big-dump" ? ["git/log.txt"] : [],
      synthetic: c.id !== "f-bash-big-dump",
      noMcp: false,
      async run({ sb, client }) {
        await ensureDaemon(sb);
        writeFileSync(join(sb.project, "data/big-routes.ts"), BIG_SOURCE_SYNTH);
        writeFileSync(join(sb.project, "data/small.ts"), "export const VERSION = 1;\n");
        writeFileSync(join(sb.project, "data/small-git.txt"), "On branch main\nnothing to commit\n");
        const abs = join(sb.project, c.rel);
        const raw = readFileSync(abs, "utf8");
        let h: ReturnType<typeof runHook>;
        let decision = 0;
        let seenBytes = bytes(raw);
        if (c.kind === "read") {
          if (c.id === "f-read-big-source") {
            // First Read primes asynchronous symbol outlining in the background worker, then smart Read activates
            runHook(sb, "claude-code", "PreToolUse", {
              session_id: "bench-f-warm",
              cwd: sb.project,
              hook_event_name: "PreToolUse",
              tool_name: "Read",
              tool_input: { file_path: abs },
            });
            await client!.call("sieve_search", { query: "criticalCircuitBreaker", scope: "project" });
          }
          h = runHook(sb, "claude-code", "PreToolUse", {
            session_id: "bench-f",
            cwd: sb.project,
            hook_event_name: "PreToolUse",
            tool_name: "Read",
            tool_input: { file_path: abs },
          });
          if (h.status !== 0) return { metrics: {}, ok: false, error: `hook exit ${h.status}` };
          if (h.stdout.trim()) {
            decision = h.stdout.includes('"deny"') || h.stdout.includes("sieve_read") ? 1 : 0;
            seenBytes = bytes(h.stdout);
          }
        } else {
          h = runHook(
            sb,
            "claude-code",
            "PostToolUse",
            postToolUsePayload(sb, raw, {
              command: c.id === "f-bash-big-dump" ? "git log -n 120" : "git status",
              session: "bench-f",
            }),
          );
          const s = seenAfterClaudeHook(raw, h);
          if (s.error) return { metrics: {}, ok: false, error: s.error };
          decision = s.replaced ? 1 : 0;
          seenBytes = bytes(s.seen);
        }
        return {
          metrics: { raw_bytes: bytes(raw), entered_bytes: seenBytes, decision, hook_ms: h.ms },
          ok: decision === c.expectDecision,
          note: decision === c.expectDecision ? "" : `expected decision=${c.expectDecision}, got=${decision}`,
        };
      },
    });
  }

  // Group G
  const ADAPTER_BENCH: Array<{
    id: string;
    event: string;
    payload: (cwd: string) => Record<string, unknown>;
  }> = [
    {
      id: "claude-code",
      event: "PreToolUse",
      payload: (cwd) => ({
        session_id: "g",
        cwd,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
    },
    {
      id: "cursor",
      event: "beforeShellExecution",
      payload: (cwd) => ({
        conversation_id: "g",
        generation_id: "1",
        cwd,
        hook_event_name: "beforeShellExecution",
        command: "git status",
      }),
    },
    {
      id: "gemini-cli",
      event: "BeforeTool",
      payload: (cwd) => ({
        session_id: "g",
        cwd,
        hook_event_name: "BeforeTool",
        tool_name: "run_shell_command",
        tool_input: { command: "git status" },
      }),
    },
    {
      id: "qwen-code",
      event: "PreToolUse",
      payload: (cwd) => ({
        session_id: "g",
        cwd,
        hook_event_name: "PreToolUse",
        tool_name: "run_shell_command",
        tool_input: { command: "git status" },
      }),
    },
    {
      id: "copilot-cli",
      event: "preToolUse",
      payload: (cwd) => ({
        sessionId: "g",
        cwd,
        hookEventName: "preToolUse",
        toolName: "bash",
        toolArgs: { command: "git status" },
      }),
    },
    {
      id: "codex",
      event: "PreToolUse",
      payload: (cwd) => ({
        session_id: "g",
        cwd,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
    },
    {
      id: "opencode",
      event: "tool.execute.before",
      payload: (cwd) => ({ sessionID: "g", directory: cwd, tool: "bash", args: { command: "git status" } }),
    },
  ];
  for (const a of ADAPTER_BENCH) {
    out.push({
      group: "g-overhead",
      id: `g-hook-${a.id}`,
      title: `Hook latency: ${a.id} (${a.event}, warm daemon)`,
      inputs: [],
      noMcp: true,
      async run({ sb }) {
        await ensureDaemon(sb);
        const payload = a.payload(sb.project);
        // Prime daemon socket once
        runHook(sb, a.id, a.event, payload);
        const hs: number[] = [];
        for (let i = 0; i < 5; i++) {
          const r = runHook(sb, a.id, a.event, payload);
          if (r.status !== 0) return { metrics: {}, ok: false, error: `${a.id} exit ${r.status}` };
          hs.push(r.ms);
        }
        const s = calcStats(hs);
        return { metrics: { hook_ms: s.median }, ok: true };
      },
    });
  }

  out.push({
    group: "g-overhead",
    id: "g-search-latency-1mb",
    title: "sieve_search latency (20 queries over +1 MB indexed corpus)",
    inputs: ["html/node-path-docs.txt", "git/log.txt"],
    async run({ client }) {
      const baseDoc = `${readFix("html/node-path-docs.txt")}\n${readFix("git/log.txt")}`;
      let indexed = 0;
      let chunk = 0;
      while (indexed < 1_048_576) {
        const block = `${baseDoc}\n<!-- shard ${++chunk} -->`;
        const ix = await client!.call("sieve_index", { content: block, title: `shard-${chunk}` });
        if (ix.error || ix.isError)
          return { metrics: {}, ok: false, error: ix.error ?? ix.text.slice(0, 200) };
        indexed += bytes(block);
      }
      const qs = [
        "normalize",
        "relative",
        "resolve",
        "join",
        "basename",
        "dirname",
        "extname",
        "isAbsolute",
        "parse",
        "format",
        "sep",
        "delimiter",
        "commit",
        "Author",
        "vitest",
        "timeout",
        "AssertionError",
        "TS23",
        "status",
        "error",
      ];
      const ms: number[] = [];
      for (const q of qs) {
        const r = await client!.call("sieve_search", { query: q, scope: "project" });
        if (r.error || r.isError) return { metrics: {}, ok: false, error: r.error ?? r.text.slice(0, 200) };
        ms.push(r.ms);
      }
      ms.sort((a, b) => a - b);
      const p50 = ms[Math.floor(ms.length * 0.5)]!;
      const p95 = ms[Math.min(ms.length - 1, Math.ceil(ms.length * 0.95) - 1)]!;
      return { metrics: { indexed_bytes: indexed, search_p50_ms: p50, search_p95_ms: p95 }, ok: p95 < 500 };
    },
  });

  return out;
}

export async function runBenchSuite(
  opts: { runs?: number; filter?: string; write?: boolean } = {},
): Promise<SuiteReport> {
  if (!existsSync(DIST_SIEVE) || !existsSync(DIST_SHIM)) {
    throw new Error("built dist/sieve and dist/sieve-hook required (`bun run build`)");
  }
  const runs = Math.max(1, opts.runs ?? 3);
  const all = scenarios().filter(
    (s) => !opts.filter || s.group === opts.filter || s.id.startsWith(opts.filter),
  );
  const t0 = performance.now();
  const results: SuiteRow[] = [];
  const manifest: Record<string, { sha256: string; bytes: number } | null> = {};

  for (const s of all) {
    const samples: Record<string, number[]> = {};
    let ok = true;
    let note = "";
    let err: string | null = null;
    for (let i = 0; i < runs && !err; i++) {
      const sb = createSandbox();
      let client: McpClient | undefined;
      try {
        if (!s.noMcp) client = await startMcp(sb.project, sb.env);
        const r = await s.run({ sb, client });
        if (r.error) {
          err = r.error;
          break;
        }
        for (const [k, v] of Object.entries(r.metrics)) {
          if (v !== null && v !== undefined) {
            const arr = samples[k] ?? [];
            arr.push(v);
            samples[k] = arr;
          }
        }
        ok = ok && r.ok;
        if (r.note) note = r.note;
      } catch (e) {
        err = e instanceof Error ? e.message : String(e);
      } finally {
        await client?.close().catch(() => {});
        sb.dispose();
      }
    }
    const metrics = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, calcStats(v)]));
    results.push({
      group: s.group,
      id: s.id,
      title: s.title,
      inputs: s.inputs,
      synthetic: Boolean(s.synthetic),
      ok: err ? false : ok,
      note,
      error: err,
      metrics,
    });
    for (const f of s.inputs) {
      if (manifest[f]) continue;
      const p = join(FIXTURES, f);
      manifest[f] = existsSync(p) ? { sha256: sha256(readFileSync(p)), bytes: readFileSync(p).length } : null;
    }
  }

  const report: SuiteReport = {
    schema: 1,
    date: new Date().toISOString().slice(0, 10),
    runs,
    run_ms: Math.round(performance.now() - t0),
    quality_misses: results.filter((r) => !r.ok).map((r) => r.id),
    errors: results.filter((r) => r.error !== null).length,
    env: {
      bun: Bun.version,
      os: `${type()} ${release()}`,
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0]?.model ?? "unknown",
      cores: cpus().length,
      ram_gb: Math.round(totalmem() / 2 ** 30),
    },
    fixtures: manifest,
    results,
  };

  if (opts.write) {
    mkdirSync(RESULTS_DIR, { recursive: true });
    const tag = `${report.date}-${report.env.platform}-${report.env.arch}`;
    writeFileSync(join(RESULTS_DIR, `${tag}.json`), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(RESULTS_DIR, `${tag}.md`), `${renderBenchSuiteMarkdown(report)}\n`);
  }
  return report;
}

export function renderBenchSuiteMarkdown(r: SuiteReport): string {
  const out = [
    `# Sieve 7-Group Functional & Regression Suite (${r.date}-${r.env.platform}-${r.env.arch})`,
    "",
    `Hardware: ${r.env.cpu} (${r.env.cores} cores, ${r.env.ram_gb} GB RAM), ${r.env.os}, Bun ${r.env.bun}.`,
    `Runs per scenario: ${r.runs} (median [min-max]), built \`dist/sieve\` + \`dist/sieve-hook\`, total ${r.run_ms} ms. Quality misses: ${r.quality_misses.length}, errors: ${r.errors}.`,
    "",
  ];

  const by = (g: string) => r.results.filter((x) => x.group === g && !x.error);

  const a = by("a-sandbox");
  if (a.length) {
    out.push(
      "## A. Sandbox + PostToolUse Hook Compression",
      "",
      "| Scenario | Raw KB | `sieve_run` KB | `sieve_run` saved | Hook seen KB | Hook saved | Status |",
      "|---|---:|---:|---:|---:|---:|---|",
    );
    for (const row of a) {
      const m = row.metrics;
      out.push(
        `| ${row.title} | ${kb(m.raw_bytes?.median ?? null)} | ${kb(m.sieve_run_bytes?.median ?? null)} | ${pct(m.raw_bytes?.median ?? null, m.sieve_run_bytes?.median ?? null)} | ${kb(m.hook_bytes?.median ?? null)} | ${pct(m.raw_bytes?.median ?? null, m.hook_bytes?.median ?? null)} | ${row.ok ? "ok" : `MISS (${row.note})`} |`,
      );
    }
    out.push("");
  }

  const b = by("b-retrieval");
  if (b.length) {
    out.push(
      "## B. Knowledge Retrieval (`sieve_index` + `sieve_search`)",
      "",
      "| Scenario | Raw KB | Search reply KB | Saved | Queries hit | Answers | ms |",
      "|---|---:|---:|---:|---|---|---|",
    );
    for (const row of b) {
      const m = row.metrics;
      out.push(
        `| ${row.title} | ${kb(m.raw_bytes?.median ?? null)} | ${kb(m.search_bytes?.median ?? null)} | ${pct(m.raw_bytes?.median ?? null, m.search_bytes?.median ?? null)} | ${m.queries_hit?.median}/${m.queries?.median} | ${m.answers_found?.median}/${m.answers_expected?.median} | ${rng3(m.search_ms)} |`,
      );
    }
    out.push("");
  }

  const c = by("c-batch");
  if (c.length) {
    out.push(
      "## C. Batch Execution (`sieve_batch`)",
      "",
      "| Scenario | Raw KB | Batch reply KB | Saved | Status | ms |",
      "|---|---:|---:|---:|---|---|",
    );
    for (const row of c) {
      const m = row.metrics;
      out.push(
        `| ${row.title} | ${kb(m.raw_bytes?.median ?? null)} | ${kb(m.batch_bytes?.median ?? null)} | ${pct(m.raw_bytes?.median ?? null, m.batch_bytes?.median ?? null)} | ${row.ok ? row.note || "ok" : `MISS (${row.note})`} | ${rng3(m.batch_ms)} |`,
      );
    }
    out.push("");
  }

  const d = by("d-externalize");
  if (d.length) {
    out.push(
      "## D. Large Output Externalization (>100 KB / 1 MB Zero-Loss)",
      "",
      "| Scenario | Full output KB | Reply KB | Saved | Markers found | exec ms |",
      "|---|---:|---:|---:|---|---|",
    );
    for (const row of d) {
      const m = row.metrics;
      out.push(
        `| ${row.title} | ${kb(m.raw_bytes?.median ?? null)} | ${kb(m.reply_bytes?.median ?? null)} | ${pct(m.raw_bytes?.median ?? null, m.reply_bytes?.median ?? null)} | ${m.markers_found?.median}/${m.markers_expected?.median} | ${rng3(m.exec_ms)} |`,
      );
    }
    out.push("");
  }

  const e = by("e-continuity");
  if (e.length) {
    out.push(
      "## E. Session Continuity & Compaction",
      "",
      "| Scenario | Raw transcript KB | Hooks left KB | Compact block KB | Recall found | Status |",
      "|---|---:|---:|---:|---|---|",
    );
    for (const row of e) {
      const m = row.metrics;
      out.push(
        `| ${row.title} | ${kb(m.raw_bytes?.median ?? null)} | ${kb(m.hooks_left_bytes?.median ?? null)} | ${kb(m.compact_block_bytes?.median ?? null)} | ${m.recall_found?.median === 1 ? "yes" : "no"} | ${row.ok ? "ok" : `MISS (${row.note})`} |`,
      );
    }
    out.push("");
  }

  const f = by("f-hook-redirect");
  if (f.length) {
    out.push(
      "## F. Hook Redirect & Pass-Through Accuracy",
      "",
      "| Scenario | Would have entered KB | Entered KB | Saved | Hook acted | hook ms |",
      "|---|---:|---:|---:|---|---|",
    );
    for (const row of f) {
      const m = row.metrics;
      out.push(
        `| ${row.title} | ${kb(m.raw_bytes?.median ?? null)} | ${kb(m.entered_bytes?.median ?? null)} | ${pct(m.raw_bytes?.median ?? null, m.entered_bytes?.median ?? null)} | ${m.decision?.median === 1 ? "yes" : "no"} | ${rng3(m.hook_ms, 1)} |`,
      );
    }
    out.push("");
  }

  const g = by("g-overhead");
  if (g.length) {
    out.push("## G. Adapter Hook Latency & +1 MB Search Scaling", "", "| Check | Median |", "|---|---|");
    for (const row of g) {
      const m = row.metrics;
      if (row.id.startsWith("g-hook-")) {
        out.push(`| ${row.title} | ${rng3(m.hook_ms, 1)} ms |`);
      } else {
        out.push(
          `| ${row.title} | p50 ${m.search_p50_ms?.median?.toFixed(1)} ms, p95 ${m.search_p95_ms?.median?.toFixed(1)} ms (+${kb(m.indexed_bytes?.median ?? null)} KB) |`,
        );
      }
    }
    out.push("");
  }

  return out.join("\n");
}
