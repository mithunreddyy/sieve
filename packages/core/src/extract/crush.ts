/**
 * Choosing which items of a long JSON array a receipt keeps (ADR 0027). Head-and-tail sampling
 * loses the one record a task is about (ADR 0022: the JSON task cost 20% more with Sieve). This
 * keeps, in order of priority: error items (never dropped while they fit 3× the budget), items
 * matching rare terms of the tool call's own intent or pattern, statistical outliers, then a head
 * sample sized by how varied the items are, and the last item. Everything is O(n) over at most
 * SCAN items, and a pure function of its input (invariant 3).
 */
import { isErrorLine } from "../errors.ts";
import { byteLength, formatInt } from "../text.ts";

export type Why = "error" | "match" | "outlier" | "head" | "tail";

export interface CrushOptions {
  /** Lowercased terms from the tool call (intent, pattern). Never the user's prompt (ADR 0023). */
  anchors: string[];
  /** Bytes for non-error items and the summary. Error items may use up to 3×. */
  budget: number;
  /** The extractor's normal reducer (long strings cut, nested arrays shortened). */
  reduce: (v: unknown) => unknown;
}

export interface CrushResult {
  kept: Array<{ index: number; value: unknown; why: Why[] }>;
  summary: string;
  dropped: number;
  errors: number;
  distinct: number;
}

const SCAN = 20_000;
const MAX_MATCH = 5;
const MAX_OUTLIERS = 6;
const SUMMARY_BYTES = 600;
const ERR_KEYS = new Set(["error", "errors", "exception", "failure", "failures"]);
const STATUS_KEYS = new Set(["status", "statusCode", "status_code", "http_status", "httpStatus"]);
const LEVEL_KEYS = new Set(["level", "severity", "conclusion", "state", "result", "outcome", "status"]);
const MESSAGE_KEYS = new Set(["message", "msg", "reason", "detail", "stderr"]);
const BAD = /^(error|err|fatal|fail(ed|ure|ing)?|critical|crit|panic|crashed|timed_out|cancelled)$/i;
const ID_KEY = /(^|_|-)(id|ids|number|num|index|idx|seq)$|Id$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const HEXISH = /^[0-9a-f-]{16,}$/i;
const URL = /^https?:\/\//;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const filled = (v: unknown) =>
  v === true ||
  (typeof v === "number" && v !== 0) ||
  (typeof v === "string" && v.trim() !== "") ||
  (Array.isArray(v) && v.length > 0) ||
  (isObj(v) && Object.keys(v).length > 0);

export function isErrorItem(v: unknown): boolean {
  if (typeof v === "string") return v.length <= 300 && isErrorLine(v);
  if (!isObj(v)) return false;
  for (const [k, x] of Object.entries(v)) {
    if (ERR_KEYS.has(k) && filled(x)) return true;
    if (STATUS_KEYS.has(k) && typeof x === "number" && x >= 400 && x < 600) return true;
    if (LEVEL_KEYS.has(k) && typeof x === "string" && BAD.test(x)) return true;
    if (MESSAGE_KEYS.has(k) && typeof x === "string" && x.length <= 300 && isErrorLine(x)) return true;
  }
  return false;
}

/** FNV-1a, 32 bits. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * An item's template: its keys and values with ids, timestamps, hashes and numbers blanked, so
 * rows that differ only in those count as one. Two levels deep.
 */
function template(v: unknown, depth = 0): string {
  if (Array.isArray(v))
    return depth >= 1 ? `[${v.length ? "…" : ""}]` : `[${v.map((x) => template(x, depth + 1)).join(",")}]`;
  if (isObj(v)) {
    if (depth >= 2) return "{…}";
    return `{${Object.keys(v)
      .map((k) => {
        const x = v[k];
        if (ID_KEY.test(k)) return `${k}=#`;
        return `${k}=${template(x, depth + 1)}`;
      })
      .join(",")}}`;
  }
  if (typeof v === "number") return "#";
  if (typeof v === "string") return TIMESTAMP.test(v) || HEXISH.test(v) ? "#" : v.slice(0, 40);
  return String(v);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Items that stand out: a rare key set, a rare category, or a numeric value far from the median. */
function outliers(items: unknown[]): Map<number, number> {
  const n = items.length;
  const rare = Math.max(1, Math.floor(n * 0.05));
  const score = new Map<number, number>();
  const bump = (i: number) => score.set(i, (score.get(i) ?? 0) + 1);
  const objs = items.map((v) => (isObj(v) ? v : null));
  const sigs = new Map<string, number[]>();
  objs.forEach((o, i) => {
    if (!o) return;
    const s = Object.keys(o).sort().join(",");
    const list = sigs.get(s);
    if (list) list.push(i);
    else sigs.set(s, [i]);
  });
  const biggest = Math.max(0, ...[...sigs.values()].map((l) => l.length));
  if (biggest >= n / 2) for (const l of sigs.values()) if (l.length <= rare) l.forEach(bump);

  const keys = new Map<string, number>();
  for (const o of objs) if (o) for (const k of Object.keys(o)) keys.set(k, (keys.get(k) ?? 0) + 1);
  for (const [k, present] of keys) {
    if (present < n / 2 || ID_KEY.test(k)) continue;
    const nums: Array<[number, number]> = [];
    const cats = new Map<string, number[]>();
    objs.forEach((o, i) => {
      const x = o?.[k];
      if (typeof x === "number" && Number.isFinite(x)) nums.push([i, x]);
      else if (typeof x === "string" || typeof x === "boolean") {
        const key = String(x);
        const l = cats.get(key);
        if (l) l.push(i);
        else cats.set(key, [i]);
      }
    });
    if (nums.length >= 8 && nums.length >= present / 2) {
      const xs = nums.map(([, x]) => x);
      const med = median(xs);
      const mad = median(xs.map((x) => Math.abs(x - med)));
      if (mad > 0) {
        for (const [i, x] of nums) if ((0.6745 * Math.abs(x - med)) / mad > 3.5) bump(i);
      } else {
        const off = nums.filter(([, x]) => x !== med);
        if (off.length <= rare) for (const [i] of off) bump(i);
      }
    }
    if (cats.size >= 2 && cats.size <= 10)
      for (const l of cats.values()) if (l.length <= rare && l.length < present) l.forEach(bump);
  }
  return score;
}

/**
 * Items holding rare tool-call terms, best first: the sum of log(n/df) over the terms each holds,
 * counted twice when the term is in a short top-level value (a title, a name), not only in a body.
 */
function matches(texts: Array<{ full: string; short: string }>, anchors: string[]): number[] {
  const n = texts.length;
  if (!anchors.length || n < 2) return [];
  const score = new Float64Array(n);
  for (const t of new Set(anchors)) {
    const hits: number[] = [];
    for (let i = 0; i < n; i++) if (texts[i]!.full.includes(t)) hits.push(i);
    if (!hits.length || hits.length > Math.max(1, n * 0.2)) continue;
    const w = Math.log(n / hits.length);
    for (const i of hits) score[i]! += texts[i]!.short.includes(t) ? 2 * w : w;
  }
  return [...score.keys()]
    .filter((i) => score[i]! > 0)
    .sort((a, b) => score[b]! - score[a]! || a - b)
    .slice(0, MAX_MATCH);
}

/** One line over all items: value counts for low-cardinality fields, ranges for numbers. */
function summarize(items: unknown[], maxBytes: number): string {
  const first = items.find(isObj);
  if (!first) return "";
  const parts: string[] = [];
  for (const k of Object.keys(first)) {
    const vals: unknown[] = [];
    for (const v of items) if (isObj(v) && k in v) vals.push(v[k]);
    if (vals.every((x) => typeof x === "number")) {
      const ns = vals as number[];
      let lo = Infinity;
      let hi = -Infinity;
      for (const x of ns) {
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
      if (ns.length) parts.push(`${k}: ${lo === hi ? lo : `${lo}–${hi}`}`);
      continue;
    }
    if (!vals.every((x) => typeof x === "string" || typeof x === "boolean" || x === null)) continue;
    const counts = new Map<string, number>();
    for (const x of vals) counts.set(String(x), (counts.get(String(x)) ?? 0) + 1);
    if (counts.size > 6 || (counts.size === 1 && (counts.has("null") || [...counts.keys()][0]!.length > 24)))
      continue;
    const top = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    parts.push(`${k}: ${top.map(([v, c]) => `${v.slice(0, 40)}×${formatInt(c)}`).join(", ")}`);
  }
  let out = "";
  for (const p of parts) {
    if (byteLength(out) + byteLength(p) + 3 > maxBytes) break;
    out += out ? ` · ${p}` : p;
  }
  return out;
}

/** Shrink an item in steps until it fits: the normal reducer, then shorter strings, then top-level values only. */
function fit(v: unknown, reduce: (v: unknown) => unknown, room: number): { value: unknown; bytes: number } {
  const size = (x: unknown) => Math.ceil(byteLength(JSON.stringify(x, null, 1)) * 1.15) + 8;
  const steps: Array<() => unknown> = [
    () => reduce(v),
    () => squeeze(v, 160, true),
    () => squeeze(v, 80, false),
  ];
  let last: unknown = v;
  let bytes = 0;
  for (const step of steps) {
    last = step();
    bytes = size(last);
    if (bytes <= room) break;
  }
  return { value: last, bytes };
}

function squeeze(v: unknown, maxString: number, nested: boolean): unknown {
  const cut = (s: string) =>
    s.length > maxString ? `${s.slice(0, maxString)}… (+${s.length - maxString} chars)` : s;
  if (typeof v === "string") return cut(v);
  if (!isObj(v)) return Array.isArray(v) ? `[${v.length} items]` : v;
  const out: Obj = {};
  for (const [k, x] of Object.entries(v)) {
    if (!nested && (x === null || x === false || x === "" || (typeof x === "string" && URL.test(x))))
      continue;
    if (typeof x === "string") out[k] = cut(x);
    else if (x === null || typeof x !== "object") out[k] = x;
    else if (nested)
      out[k] = Array.isArray(x)
        ? `[${x.length} items]`
        : `{${Object.keys(x).slice(0, 6).join(", ")}${Object.keys(x).length > 6 ? ", …" : ""}}`;
  }
  return out;
}

export function crushArray(all: unknown[], opts: CrushOptions): CrushResult {
  const items = all.length > SCAN ? all.slice(0, SCAN) : all;
  const n = items.length;
  const why = new Map<number, Why[]>();
  const mark = (i: number, w: Why) => {
    const l = why.get(i);
    if (!l) why.set(i, [w]);
    else if (!l.includes(w)) l.push(w);
  };

  const errorIdx: number[] = [];
  for (let i = 0; i < n; i++) if (isErrorItem(items[i])) errorIdx.push(i);
  const texts = opts.anchors.length
    ? items.map((v) => ({
        full: JSON.stringify(v).toLowerCase(),
        short: isObj(v)
          ? Object.values(v)
              .filter((x): x is string => typeof x === "string" && x.length <= 120 && !URL.test(x))
              .join("\n")
              .toLowerCase()
          : "",
      }))
    : [];
  const matchIdx = matches(
    texts,
    opts.anchors.map((a) => a.toLowerCase()),
  );
  const outlierIdx = [...outliers(items)]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, MAX_OUTLIERS)
    .map(([i]) => i);
  const distinct = new Set(items.map((v) => fnv(template(v)))).size;
  const headCount = distinct / Math.max(1, n) < 0.2 ? 1 : 3;

  const summary = summarize(items, Math.min(SUMMARY_BYTES, Math.floor(opts.budget / 4)));
  let room = Math.max(200, opts.budget - byteLength(summary) - 160);
  let errRoom = opts.budget * 3;
  const chosen = new Map<number, unknown>();
  for (const i of errorIdx) {
    const f = fit(items[i], opts.reduce, errRoom);
    if (f.bytes > errRoom && chosen.size) break;
    chosen.set(i, f.value);
    mark(i, "error");
    errRoom -= f.bytes;
  }
  const order: Array<[number, Why]> = [
    ...matchIdx.map((i): [number, Why] => [i, "match"]),
    ...outlierIdx.map((i): [number, Why] => [i, "outlier"]),
    ...Array.from({ length: Math.min(headCount, n) }, (_, i): [number, Why] => [i, "head"]),
    [n - 1, "tail"],
  ];
  for (const [i, w] of order) {
    if (chosen.has(i)) {
      mark(i, w);
      continue;
    }
    const f = fit(items[i], opts.reduce, room);
    if (f.bytes > room) {
      if (chosen.size) continue;
    }
    chosen.set(i, f.value);
    mark(i, w);
    room -= f.bytes;
  }

  const kept = [...chosen.keys()]
    .sort((a, b) => a - b)
    .map((index) => ({ index, value: chosen.get(index), why: why.get(index)! }));
  return { kept, summary, dropped: all.length - kept.length, errors: errorIdx.length, distinct };
}

/** The kept items in original order, with a marker for every gap so indexes stay readable. */
export function renderCrushed(r: CrushResult, total: number): unknown[] {
  const out: unknown[] = [];
  let next = 0;
  const gap = (from: number, to: number) => {
    if (to < from) return;
    out.push(`… ${formatInt(to - from + 1)} ${to === from ? "item" : "items"} (indexes ${from}-${to}) …`);
  };
  for (const k of r.kept) {
    gap(next, k.index - 1);
    out.push(k.value);
    next = k.index + 1;
  }
  gap(next, total - 1);
  return out;
}

/** "27 of 30 items (kept: 1 matching, 2 outliers, 3 first, the last)". */
export function describeCrush(r: CrushResult, total: number): string {
  const c = (w: Why) => r.kept.filter((k) => k.why[0] === w).length;
  const bits = [
    c("error") && `${c("error")} error${c("error") === 1 ? "" : "s"}`,
    c("match") && `${c("match")} matching`,
    c("outlier") && `${c("outlier")} outlier${c("outlier") === 1 ? "" : "s"}`,
    c("head") && `${c("head")} first`,
    c("tail") && "the last",
  ].filter(Boolean);
  return `${formatInt(total - r.kept.length)} of ${formatInt(total)} items of the main array (kept: ${bits.join(", ")})`;
}
