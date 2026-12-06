import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadSearchCases, type SearchCase } from "./searcheval.ts";
import { startMcp } from "./suite.ts";

const REPO = resolve(import.meta.dir, "../../..");
const DIST_SIEVE = join(REPO, "dist", "sieve");
const FIXTURES = join(REPO, "packages", "core", "fixtures");

export const ADVERSARIAL_PROBES: string[] = [
  '"',
  '""',
  '"unbalanced',
  "*",
  "a*b",
  "NEAR",
  "NEAR(a b)",
  "NEAR(normalize resolve, 5)",
  "AND",
  "OR",
  "NOT",
  "normalize AND resolve",
  "normalize OR resolve",
  "normalize NOT resolve",
  "^normalize",
  "^",
  ":",
  "title:normalize",
  "body:commit",
  "(",
  ")",
  "(normalize",
  "normalize)",
  "(a OR b) AND NOT c",
  "-",
  "--",
  "+",
  "{a b}",
  "col:*",
  "'single'",
  "\\",
  "\u0000",
  "ç ğ ş",
  '"normalize resolve"',
  'normalize"resolve',
  "SELECT * FROM chunks;",
];

export interface ProbeReport {
  heldout_cases: number;
  heldout_recall_at_5: number;
  heldout_mrr_at_10: number;
  heldout_zero_hit: number;
  latency_plus_1mb: {
    extra_indexed_bytes: number;
    queries: number;
    p50_ms: number;
    p95_ms: number;
  };
  probes_tested: number;
  probe_failures: Array<{ query: string; scope: string; error: string }>;
  passed: boolean;
}

function pctile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]! * 10) / 10;
}

export async function runSearchProbes(): Promise<ProbeReport> {
  if (!existsSync(DIST_SIEVE)) throw new Error("built dist/sieve required (`bun run build`)");
  const tmp = realpathSync.native(mkdtempSync("/tmp/sv-probes-"));
  const home = join(tmp, "home");
  const project = join(tmp, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  spawnSync("git", ["init", "-q", project], { stdio: "ignore" });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    SIEVE_HOME: home,
    SIEVE_BIN: DIST_SIEVE,
  };

  const client = await startMcp(project, env);
  try {
    const cases = loadSearchCases();
    const seenFixtures = new Set<string>();
    for (const c of cases) {
      if (seenFixtures.has(c.fixture)) continue;
      seenFixtures.add(c.fixture);
      const raw = readFileSync(join(FIXTURES, c.fixture), "utf8");
      const ix = await client.call("sieve_index", { content: raw, title: c.fixture });
      if (ix.error || ix.isError) throw new Error(`index ${c.fixture} failed: ${ix.error ?? ix.text}`);
    }

    const heldout = cases.filter((c): c is SearchCase => c.split === "heldout");
    let r5 = 0;
    let mrr = 0;
    let zero = 0;
    for (const c of heldout) {
      const sr = await client.call("sieve_search", { query: c.query, scope: "project" });
      if (sr.error || sr.isError) throw new Error(`heldout query failed: ${sr.error ?? sr.text}`);
      if (sr.text.startsWith("No archived matches")) {
        zero++;
        continue;
      }
      // Split hits formatted by tools.ts: "\n1. s_... \n   snippet"
      const hits = sr.text.split(/\n(?=\d+\.\s+s_)/);
      const rankIdx = hits.findIndex((h) => h.includes(c.answer));
      if (rankIdx >= 0 && rankIdx < 5) r5++;
      if (rankIdx >= 0) mrr += 1 / (rankIdx + 1);
    }

    // Load +1 MB extra content and measure held-out p50 / p95 search latency
    const baseDoc = readFileSync(join(FIXTURES, "html/node-path-docs.txt"), "utf8");
    let extraBytes = 0;
    let shard = 0;
    while (extraBytes < 1_048_576) {
      const text = `${baseDoc}\n<!-- shard ${++shard} -->`;
      const ix = await client.call("sieve_index", { content: text, title: `extra-${shard}` });
      if (ix.error || ix.isError) throw new Error(`extra index failed: ${ix.error ?? ix.text}`);
      extraBytes += Buffer.byteLength(text, "utf8");
    }
    const ms: number[] = [];
    for (const c of heldout) {
      const sr = await client.call("sieve_search", { query: c.query, scope: "project" });
      ms.push(sr.ms);
    }

    // Adversarial FTS5 operator / syntax / control-char probes
    const probeFailures: Array<{ query: string; scope: string; error: string }> = [];
    for (const q of ADVERSARIAL_PROBES) {
      for (const scope of ["project", "worktree"] as const) {
        const sr = await client.call("sieve_search", { query: q, scope });
        if (sr.error || sr.isError || /^Internal error/i.test(sr.text)) {
          probeFailures.push({ query: JSON.stringify(q), scope, error: sr.error ?? sr.text.slice(0, 160) });
        }
      }
    }

    return {
      heldout_cases: heldout.length,
      heldout_recall_at_5: heldout.length ? Math.round((r5 / heldout.length) * 1000) / 1000 : 0,
      heldout_mrr_at_10: heldout.length ? Math.round((mrr / heldout.length) * 1000) / 1000 : 0,
      heldout_zero_hit: zero,
      latency_plus_1mb: {
        extra_indexed_bytes: extraBytes,
        queries: ms.length,
        p50_ms: pctile(ms, 0.5),
        p95_ms: pctile(ms, 0.95),
      },
      probes_tested: ADVERSARIAL_PROBES.length,
      probe_failures: probeFailures,
      passed: probeFailures.length === 0 && r5 > 0,
    };
  } finally {
    await client.close().catch(() => {});
    try {
      spawnSync(DIST_SIEVE, ["daemon", "stop"], { cwd: project, env, stdio: "ignore", timeout: 4000 });
    } catch {}
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}

export function renderProbeReport(r: ProbeReport): string {
  const lines = [
    "## Search Held-Out Recall & Adversarial FTS5 Probes",
    "",
    `- Held-out cases: ${r.heldout_cases} | recall@5: ${r.heldout_recall_at_5} | MRR@10: ${r.heldout_mrr_at_10} | zero-hit: ${r.heldout_zero_hit}`,
    `- Latency (+${(r.latency_plus_1mb.extra_indexed_bytes / 1024).toFixed(0)} KB indexed, ${r.latency_plus_1mb.queries} queries): p50 ${r.latency_plus_1mb.p50_ms} ms | p95 ${r.latency_plus_1mb.p95_ms} ms`,
    `- Adversarial FTS5 probes (${r.probes_tested} queries × 2 scopes): ${r.probe_failures.length} failure(s)`,
  ];
  for (const f of r.probe_failures) lines.push(`  - FAIL ${f.scope} ${f.query}: ${f.error}`);
  return lines.join("\n");
}
