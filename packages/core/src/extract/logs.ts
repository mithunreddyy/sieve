import { isErrorLine } from "../errors.ts";
import type { Extractor } from "./types.ts";
import { compact, lines, plural, share } from "./util.ts";

const LOG_LINE =
  /^(\[?\d{4}-\d{2}-\d{2}[T ]\d|\[?\d{2}:\d{2}:\d{2}|\w{3} {1,2}\d{1,2} \d{2}:\d{2}|(npm|yarn|pnpm) (silly|verbose|http|info|timing|warn|error)|\[?(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|FATAL|CRITICAL)\]?\b|time=|level=|\{"(time|level|ts|msg)")/;

/** A token is variable if it contains a digit, or looks like a path, URL, hex id or quoted value. */
const VARIABLE = /\d|^[a-f0-9]{8,}$|^(https?:|\/|\.\/)|^["'].*["']$|@/i;

interface Cluster {
  tokens: string[];
  count: number;
  first: number;
  last: number;
  firstLine: string;
  lastLine: string;
  errors: number[];
  samples?: string[];
}

const METRIC_KV =
  /(?:"|\b)(latency_ms|duration_ms|elapsed_ms|dur_ms|took_ms|latency|duration)\s*(?:"?\s*[:=]\s*)(\d+(?:\.\d+)?)\b/gi;

/** Summarize keyed numeric telemetry (min/p50/p95/max) across a repeated cluster when metrics vary. */
function summarizeClusterMetrics(clusterLines: string[]): string[] {
  if (clusterLines.length < 8) return [];
  const series = new Map<string, number[]>();
  for (const line of clusterLines) {
    METRIC_KV.lastIndex = 0;
    for (let m = METRIC_KV.exec(line); m; m = METRIC_KV.exec(line)) {
      const k = m[1]!.toLowerCase();
      const v = Number(m[2]);
      if (!Number.isFinite(v)) continue;
      const arr = series.get(k);
      if (arr) arr.push(v);
      else series.set(k, [v]);
    }
  }
  const out: string[] = [];
  for (const [k, xs] of series) {
    if (xs.length < 5) continue;
    xs.sort((a, b) => a - b);
    const min = xs[0]!;
    const max = xs[xs.length - 1]!;
    if (min === max) continue;
    const p50 = xs[Math.floor((xs.length - 1) * 0.5)]!;
    const p95 = xs[Math.floor((xs.length - 1) * 0.95)]!;
    out.push(`${k}: min=${min} p50=${p50} p95=${p95} max=${max}`);
    if (out.length >= 2) break;
  }
  return out;
}

/**
 * Drain-style template clustering: lines with the same token count and first two words are
 * merged when at least 60% of tokens agree exactly (variable tokens are pre-masked as <*>); the positions that differ become <*>.
 * Clusters print as "N× template" with their first and last example. Error lines are
 * never folded away: every error-like line is kept (up to 30 per cluster, then counted).
 */
export function cluster(ls: string[]): Cluster[] {
  const buckets = new Map<string, Cluster[]>();
  const all: Cluster[] = [];
  ls.forEach((line, i) => {
    if (!line.trim()) return;
    const toks = line
      .trim()
      .split(/\s+/)
      .map((t) => (VARIABLE.test(t) ? "<*>" : t));
    // Bucket on length and the first two tokens (Drain's prefix tree, two levels deep).
    const key = `${toks.length}\u0000${toks[0]}\u0000${toks.length > 2 ? toks[1] : ""}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    let best: Cluster | null = null;
    let bestSim = 0;
    for (const c of bucket) {
      let same = 0;
      // Only exact agreement counts. Letting a wildcard match anything makes templates swallow
      // unrelated lines once they have generalised (all 5-token "npm …" lines become one).
      for (let k = 0; k < toks.length; k++) if (c.tokens[k] === toks[k]) same++;
      const sim = same / toks.length;
      if (sim >= 0.6 && sim > bestSim) {
        best = c;
        bestSim = sim;
      }
    }
    const isErr = isErrorLine(line);
    if (best) {
      best.tokens = best.tokens.map((t, k) => (t === toks[k] ? t : "<*>"));
      best.count++;
      best.last = i;
      best.lastLine = line;
      if (best.samples && best.samples.length < 200) best.samples.push(line);
      if (isErr) best.errors.push(i);
    } else {
      const c: Cluster = {
        tokens: toks,
        count: 1,
        first: i,
        last: i,
        firstLine: line,
        lastLine: line,
        errors: isErr ? [i] : [],
        samples: [line],
      };
      bucket.push(c);
      all.push(c);
    }
  });
  return all;
}

const STACK_FRAME =
  /^\s+(at\s+.+|File ".*", line \d+.*|Caused by:\s+.+|\.\.\. \d+ more)$|^\t.*\.(go|rs|java|ts|js):\d+/;

/** Collapse repeated multi-line stack traces while keeping the first occurrence verbatim. */
function foldRepeatedStacks(ls: string[]): { lines: string[]; foldedStacks: number } {
  const out: string[] = [];
  const seen = new Map<string, string>();
  let foldedStacks = 0;
  let i = 0;
  while (i < ls.length) {
    if (!STACK_FRAME.test(ls[i]!)) {
      out.push(ls[i]!);
      i++;
      continue;
    }
    const start = i;
    while (i < ls.length && STACK_FRAME.test(ls[i]!)) i++;
    const frames = ls.slice(start, i);
    if (frames.length < 3) {
      out.push(...frames);
      continue;
    }
    // Parametric normalization collapses stack traces whose runtime addresses/UUIDs/goroutine IDs differ.
    const key = frames
      .map((f) =>
        f
          .trim()
          .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
          .replace(/\b(?=[0-9a-f-]*\d)[0-9a-f-]{6,}\b/gi, "<id>")
          .replace(/\b(goroutine|thread|worker|tid|pid)[\s:#=]+\d+\b/gi, "$1 <n>"),
      )
      .join("\n");
    const firstAt = seen.get(key);
    if (firstAt) {
      out.push(`    [same stack trace as ${firstAt} (${frames.length} frames)]`);
      foldedStacks++;
    } else {
      seen.set(key, `L${start + 1}–L${i}`);
      out.push(...frames);
    }
  }
  return { lines: out, foldedStacks };
}

/** Cluster NDJSON log lines by (level, message template, sorted keys) so messages with spaces merge cleanly. */
function clusterNdjson(ls: string[]): Cluster[] | null {
  const sample = ls.filter((l) => l.trim()).slice(0, 60);
  if (!sample.length) return null;
  let jsonCount = 0;
  for (const l of sample) if (l.trimStart().startsWith("{")) jsonCount++;
  if (jsonCount < sample.length * 0.6) return null;

  const by = new Map<string, Cluster>();
  const all: Cluster[] = [];
  ls.forEach((line, i) => {
    const t = line.trim();
    if (!t) return;
    let obj: Record<string, unknown> | null = null;
    if (t.startsWith("{")) {
      try {
        const parsed = JSON.parse(t);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
          obj = parsed as Record<string, unknown>;
      } catch {}
    }
    if (!obj) {
      const key = `raw:${t.split(/\s+/).slice(0, 2).join(" ")}`;
      let c = by.get(key);
      if (!c) {
        c = { tokens: [t], count: 0, first: i, last: i, firstLine: line, lastLine: line, errors: [] };
        by.set(key, c);
        all.push(c);
      }
      c.count++;
      c.last = i;
      c.lastLine = line;
      if (isErrorLine(line)) c.errors.push(i);
      return;
    }
    const lvl = String(obj.level ?? obj.severity ?? obj.lvl ?? "");
    const rawMsg = String(obj.msg ?? obj.message ?? obj.event ?? obj.path ?? "");
    const msgTpl = rawMsg.replace(/\b[0-9a-f]{8,}\b/gi, "<*>").replace(/\d+/g, "<*>");
    const keys = Object.keys(obj).sort().join(",");
    const key = `${lvl}\u0000${msgTpl}\u0000${keys}`;
    let c = by.get(key);
    if (!c) {
      c = {
        tokens: [`{${lvl ? `level=${lvl} ` : ""}${msgTpl || keys}}`],
        count: 0,
        first: i,
        last: i,
        firstLine: line,
        lastLine: line,
        errors: [],
        samples: [],
      };
      by.set(key, c);
      all.push(c);
    }
    c.count++;
    c.last = i;
    c.lastLine = line;
    if (c.samples && c.samples.length < 200) c.samples.push(line);
    if (isErrorLine(line) || /^(err|error|fatal|crit|panic)/i.test(lvl)) c.errors.push(i);
  });
  return all.length ? all : null;
}

export const logs: Extractor = {
  id: "logs",
  detect: ({ text }) => {
    const ls = lines(text);
    if (ls.length < 40) return 0;
    const sh = share(ls, LOG_LINE);
    // Almost every line a log line: clustering beats any command-based guess (npm --loglevel silly).
    if (sh >= 0.85) return 92;
    if (sh >= 0.6) return 60;
    // Logs with multi-line indented stack traces dilute single-line LOG_LINE share;
    // score high when log headers + stack frames account for most non-empty lines.
    let logCount = 0;
    let stackCount = 0;
    let nonEmpty = 0;
    for (const l of ls) {
      if (!l.trim()) continue;
      nonEmpty++;
      if (LOG_LINE.test(l)) logCount++;
      else if (STACK_FRAME.test(l)) stackCount++;
    }
    if (logCount >= 5 && nonEmpty > 0) {
      const combined = (logCount + stackCount) / nonEmpty;
      if (combined >= 0.75) return 92;
      if (combined >= 0.6) return 75;
    }
    return 0;
  },
  extract({ text }) {
    const rawLines = lines(text);
    const { lines: ls, foldedStacks } = foldRepeatedStacks(rawLines);
    const ndjson = clusterNdjson(ls);
    const clusters = ndjson ?? cluster(ls);
    if (clusters.length >= ls.length * 0.8 && foldedStacks === 0) return null; // nothing repeats; clustering would not help
    const out: string[] = [`${plural(rawLines.length, "line")} in ${plural(clusters.length, "pattern")}:`];
    let folded = 0;
    for (const c of clusters) {
      if (c.count === 1) {
        out.push(`L${c.first + 1}: ${c.firstLine}`);
        continue;
      }
      folded += c.count;
      out.push(`${c.count}× ${c.tokens.join(" ")}`);
      out.push(`    first L${c.first + 1}: ${c.firstLine}`);
      if (c.last !== c.first) out.push(`    last  L${c.last + 1}: ${c.lastLine}`);
      const metrics = c.count >= 8 && c.samples ? summarizeClusterMetrics(c.samples) : [];
      if (metrics.length) out.push(`    metrics: ${metrics.join(" · ")}`);
      const errs = c.errors.filter((i) => i !== c.first && i !== c.last);
      for (const i of errs.slice(0, 30)) out.push(`    error L${i + 1}: ${ls[i]}`);
      if (errs.length > 30)
        out.push(`    … ${errs.length - 30} more error lines in this pattern (in the archive)`);
    }
    return {
      extractor: "logs",
      body: out.join("\n"),
      dropped: compact([
        folded > 0 &&
          `${plural(folded, "line")} folded into repeating patterns (first and last of each kept)`,
        foldedStacks > 0 && `${plural(foldedStacks, "repeated stack trace")} collapsed`,
      ]),
      keptVerbatim: clusters.some((c) => c.errors.length > 0),
    };
  },
};
