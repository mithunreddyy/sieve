/**
 * Line-ranking evaluation (ADR 0031): for each case, does a scorer put the answer line at the top of
 * a tool output? Cases are in ../lines-eval.json; outputs come from the generators the paired live
 * runs used (live/make.py, live/make_heldout.py), the slice-1 replay tasks, and two inline outputs
 * copied from core/test/match.test.ts.
 *
 * The four "baseline" scorers below are frozen copies of the rules Sieve used before ADR 0031, kept
 * here so the comparison stays reproducible after the callers change.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bm25Lines, cleanPrompt, intentTerms, lineTerms, queryTerms } from "@sieve/core";
import { replayTasks } from "./tasks.ts";

export type LineScorer = (lines: string[], query: string) => ArrayLike<number>;
export interface Metrics {
  n: number;
  hit1: number;
  hit5: number;
  mrr: number;
}
export interface LineCase {
  id: string;
  split: "dev" | "heldout";
  source: string;
  query: string;
  target: string;
  make?: [string, string];
  read?: string;
  run?: string[];
  replay?: string;
  inline?: "config400" | "migrate600";
}
export interface CaseResult {
  id: string;
  split: LineCase["split"];
  /** 1-based pessimistic rank of the answer line (ties count against it); null when it scored 0. */
  rank: number | null;
  /** Of the top 5, how many share the top line's template (repeats.ts `template`). */
  sameTemplateTop5: number;
}

const LIVE = join(import.meta.dir, "..", "live");
const EVAL = join(import.meta.dir, "..", "lines-eval.json");

function inline(kind: "config400" | "migrate600"): string {
  if (kind === "config400") {
    const env = Array.from({ length: 400 }, (_, i) => `SERVICE_${i}_TIMEOUT_MS=${1000 + i}`);
    env.splice(233, 0, "PAYMENTS_SERVICE_PORT=8443");
    return env.join("\n");
  }
  const log = Array.from(
    { length: 600 },
    (_, i) =>
      `2026-11-12T09:${String(i % 60).padStart(2, "0")}:00Z migrate: applied 2026${String(i).padStart(4, "0")}_step ok`,
  );
  log.splice(
    420,
    0,
    "2026-11-12T09:41:00Z migrate: 20261112_add_index FAILED: duplicate key value violates unique constraint",
  );
  return log.join("\n");
}

/** The tool output a case is about, rebuilt from its generator. */
export function caseOutput(c: LineCase): string {
  if (c.inline) return inline(c.inline);
  if (c.replay) {
    const t = replayTasks().find((r) => r.id === c.replay);
    if (!t) throw new Error(`no replay task ${c.replay}`);
    return t.output;
  }
  if (!c.make) throw new Error(`case ${c.id} has no output`);
  const dir = mkdtempSync(join(tmpdir(), "sv-lines-"));
  try {
    const g = spawnSync("python3", ["-I", join(LIVE, c.make[0]), c.make[1], dir], { encoding: "utf8" });
    if (g.status !== 0) throw new Error(`${c.make.join(" ")}: ${g.stderr}`);
    if (c.read) return readFileSync(join(dir, c.read), "utf8");
    const r = spawnSync(c.run![0]!, c.run!.slice(1), { cwd: dir, encoding: "utf8" });
    // grep -r lists files in directory order; sort so the output is the same on every filesystem.
    return c.run![0] === "grep" ? r.stdout.trimEnd().split("\n").sort().join("\n") : r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function loadCases(): LineCase[] {
  return (JSON.parse(readFileSync(EVAL, "utf8")) as { cases: LineCase[] }).cases;
}

const template = (line: string) => line.replace(/\b[0-9a-f]{12,}\b/gi, "<h>").replace(/\d+/g, "<n>");

export function evalCase(c: LineCase, lines: string[], score: LineScorer): CaseResult {
  const hits = lines.flatMap((l, i) => (l.includes(c.target) ? [i] : []));
  if (hits.length !== 1) throw new Error(`case ${c.id}: target is in ${hits.length} lines, not exactly one`);
  const s = score(lines, c.query);
  const t = s[hits[0]!]!;
  let rank: number | null = null;
  if (t > 0) {
    let ge = 0;
    for (let i = 0; i < lines.length; i++) if (s[i]! >= t) ge++;
    rank = ge;
  }
  const order = [...lines.keys()].filter((i) => s[i]! > 0).sort((a, b) => s[b]! - s[a]! || a - b);
  const top = order[0];
  const sameTemplateTop5 =
    top === undefined
      ? 0
      : order.slice(0, 5).filter((i) => template(lines[i]!) === template(lines[top]!)).length;
  return { id: c.id, split: c.split, rank, sameTemplateTop5 };
}

export function metrics(rs: CaseResult[]): Metrics {
  const n = rs.length;
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    n,
    hit1: r3(rs.filter((r) => r.rank === 1).length / n),
    hit5: r3(rs.filter((r) => r.rank !== null && r.rank <= 5).length / n),
    mrr: r3(rs.reduce((a, r) => a + (r.rank ? 1 / r.rank : 0), 0) / n),
  };
}

let cache: Array<{ c: LineCase; lines: string[] }> | null = null;
function prepared() {
  cache ??= loadCases().map((c) => {
    const lines = caseOutput(c).split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return { c, lines };
  });
  return cache;
}

export function runLineEval(
  score: LineScorer,
  splits: Array<LineCase["split"]> = ["dev", "heldout"],
): { dev?: Metrics; heldout?: Metrics; cases: CaseResult[] } {
  const cases = prepared()
    .filter(({ c }) => splits.includes(c.split))
    .map(({ c, lines }) => evalCase(c, lines, score));
  const out: { dev?: Metrics; heldout?: Metrics; cases: CaseResult[] } = { cases };
  for (const sp of splits) out[sp] = metrics(cases.filter((r) => r.split === sp));
  return out;
}

// ---- Frozen baselines (the rules before ADR 0031) ----

const wordsSplit = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** fold.ts fallbackPlan: substring term counts, whole words double, the exact phrase a bonus. */
export const foldBaseline: LineScorer = (lines, query) => {
  const terms = intentTerms(query, true);
  const phrase = query.toLowerCase().trim();
  return lines.map((l) => {
    const low = l.toLowerCase();
    let score = 0;
    let words: Set<string> | null = null;
    for (const x of terms) {
      if (!low.includes(x)) continue;
      words ??= new Set(queryTerms(low));
      score += words.has(x) ? 2 : 1;
    }
    if (score > 0 && terms.length > 1 && low.includes(phrase)) score += 2 * terms.length;
    return score;
  });
};

/** repeats.ts intentLines: any line holding a term found in at most 5% of lines (a 0/1 score). */
export const repeatsBaseline: LineScorer = (lines, query) => {
  const terms = wordsSplit(query).filter((w) => w.length >= 3 || /^\d+$/.test(w));
  const sets = lines.map((l) => new Set(wordsSplit(l)));
  const rare = terms.filter((t) => {
    let c = 0;
    for (const s of sets) if (s.has(t)) c++;
    return c > 0 && c <= Math.max(1, lines.length * 0.05);
  });
  return sets.map((s) => (rare.some((t) => s.has(t)) ? 1 : 0));
};

const MATCH_STOP = new Set(
  "the a an and or of to in on at for with by from is are was were be been it its this that these those what which who whom whose why how when where does do did can could should would will shall may might me my our your you we they them their only reply return give tell show find please just exactly about there here into than then also".split(
    " ",
  ),
);
const plural = (w: string) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

/** match.ts matchingLines: sum of log(N/df) over prompt words in at most 5% of lines. */
export const matchBaseline: LineScorer = (lines, query) => {
  const terms: string[] = [];
  for (const w of wordsSplit(cleanPrompt(query))) {
    if (MATCH_STOP.has(w) || (w.length < 3 && !/^\d+$/.test(w))) continue;
    const f = plural(w);
    if (!terms.includes(f)) terms.push(f);
    if (terms.length >= 24) break;
  }
  const n = lines.length;
  const sets = lines.map((l) => new Set(wordsSplit(l).map(plural)));
  const df = new Map<string, number>();
  for (const t of terms) {
    let c = 0;
    for (const s of sets) if (s.has(t)) c++;
    if (c > 0 && c / n <= 0.05) df.set(t, c);
  }
  return sets.map((s) => {
    let score = 0;
    for (const [t, c] of df) if (s.has(t)) score += Math.log(n / c);
    return score;
  });
};

/** crush.ts matches (on lines): substring IDF log(N/df) over anchors in at most 20% of lines. */
export const crushBaseline: LineScorer = (lines, query) => {
  const joined = query.toLowerCase().match(/[\p{L}\p{N}_]+(?:[-./:@][\p{L}\p{N}_]+)+/gu) ?? [];
  const anchors = [...new Set([...joined, ...intentTerms(query, true)])];
  const n = lines.length;
  const low = lines.map((l) => l.toLowerCase());
  const score = new Array<number>(n).fill(0);
  for (const t of anchors) {
    const hits: number[] = [];
    for (let i = 0; i < n; i++) if (low[i]!.includes(t)) hits.push(i);
    if (!hits.length || hits.length > Math.max(1, n * 0.2)) continue;
    const w = Math.log(n / hits.length);
    for (const i of hits) score[i]! += w;
  }
  return score;
};

export const BASELINES: Record<string, LineScorer> = {
  fold: foldBaseline,
  repeats: repeatsBaseline,
  match: matchBaseline,
  crush: crushBaseline,
};

/** BM25 over the query's terms (rank.ts), with the settings being compared. */
export function bm25Scorer(opts: { maxDfShare: number; splitIdentifiers: boolean }): LineScorer {
  return (lines, query) => {
    const terms = lineTerms(cleanPrompt(query), opts.splitIdentifiers).filter(
      (t) => !MATCH_STOP.has(t) && (t.length >= 3 || /^\d+$/.test(t)),
    );
    return bm25Lines(lines, [...new Set(terms)], opts);
  };
}

export function renderLineEval(splits: Array<LineCase["split"]>): string {
  const scorers: Record<string, LineScorer> = { ...BASELINES };
  for (const maxDfShare of [1, 0.2, 0.05])
    for (const splitIdentifiers of [false, true])
      scorers[`bm25 df≤${maxDfShare}${splitIdentifiers ? " split" : ""}`] = bm25Scorer({
        maxDfShare,
        splitIdentifiers,
      });
  const out: string[] = [];
  for (const sp of splits) {
    out.push(
      `\n### ${sp}\n`,
      "| scorer | n | hit@1 | hit@5 | MRR | misses (rank or —) |",
      "|---|---:|---:|---:|---:|---|",
    );
    for (const [name, s] of Object.entries(scorers)) {
      const r = runLineEval(s, [sp]);
      const m = r[sp]!;
      const miss = r.cases
        .filter((c) => c.rank !== 1)
        .map((c) => `${c.id} ${c.rank ?? "—"}`)
        .join(", ");
      out.push(`| ${name} | ${m.n} | ${m.hit1} | ${m.hit5} | ${m.mrr} | ${miss} |`);
    }
  }
  const crowd = runLineEval(BASELINES.match!).cases.filter((c) => c.sameTemplateTop5 > 2);
  out.push(
    `\nTop-5 crowding (match baseline: cases where 3+ of the top 5 share one template): ${crowd.length ? crowd.map((c) => `${c.id} ${c.sameTemplateTop5}`).join(", ") : "none"}`,
  );
  return out.join("\n");
}
