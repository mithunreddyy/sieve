import { intentTerms } from "../intent.ts";
import { queryTerms } from "../search.ts";
import { byteLength } from "../text.ts";
import { crushArray, describeCrush, renderCrushed } from "./crush.ts";
import type { Extractor } from "./types.ts";
import { compact, plural } from "./util.ts";

const MAX_ITEMS = 20;
const KEEP_HEAD = 3;
const MAX_STRING = 600;
const MAX_LOSSLESS_ROWS = 250;

const isScalar = (v: unknown) =>
  v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/**
 * Lossless tabular encoding for flat, key-uniform object arrays (Headroom Stage 1):
 * lifts shared keys into one `schema` row and encodes each item as a positional JSON array,
 * keeping every value exact while eliminating repeated key tokens.
 */
function flatSchema(items: unknown[]): string[] | null {
  if (items.length < 4) return null;
  const freq = new Map<string, number>();
  for (const it of items.slice(0, 50)) {
    if (!it || typeof it !== "object" || Array.isArray(it)) return null;
    const entries = Object.entries(it);
    if (entries.some(([, v]) => !isScalar(v))) return null;
    for (const [k] of entries) freq.set(k, (freq.get(k) ?? 0) + 1);
  }
  const keys = [...freq.keys()];
  if (keys.length < 3 || keys.length > 16) return null;
  const sampleN = Math.min(items.length, 50);
  const shared = keys.filter((k) => (freq.get(k) ?? 0) >= sampleN * 0.8);
  if (shared.length < keys.length * 0.8) return null;
  for (const it of items) {
    if (!it || typeof it !== "object" || Array.isArray(it)) return null;
    for (const [k, v] of Object.entries(it)) {
      if (!isScalar(v) || !freq.has(k)) return null;
    }
  }
  return keys;
}

function encodeTabular(
  items: unknown[],
  keys: string[],
  reduce: (v: unknown) => unknown,
  indexes?: number[],
): string {
  const rows = items.map((it, i) => {
    const obj = it as Record<string, unknown>;
    const vals = keys.map((k) => reduce(k in obj ? obj[k] : null));
    return indexes ? `${indexes[i]}: ${JSON.stringify(vals)}` : JSON.stringify(vals);
  });
  return `schema (${items.length} rows): ${JSON.stringify(keys)}\n${rows.join("\n")}`;
}

/** A type sketch of a JSON value, two levels deep: `array[30] of object{id, title, user{…}}`. */
export function shape(v: unknown, depth = 0): string {
  if (Array.isArray(v)) {
    if (!v.length) return "array[0]";
    const kinds = [
      ...new Set(v.slice(0, 50).map((x) => (x === null ? "null" : Array.isArray(x) ? "array" : typeof x))),
    ];
    return `array[${v.length}] of ${kinds.length === 1 && kinds[0] === "object" && depth < 2 ? shape(v[0], depth + 1) : kinds.join("|")}`;
  }
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (depth >= 2) return `object{${plural(keys.length, "key")}}`;
    const parts = keys.slice(0, 30).map((k) => {
      const x = (v as Record<string, unknown>)[k];
      return x && typeof x === "object" ? `${k}: ${shape(x, depth + 1)}` : k;
    });
    return `object{${parts.join(", ")}${keys.length > 30 ? `, … ${keys.length - 30} more` : ""}}`;
  }
  return v === null ? "null" : typeof v;
}

/** The longest array of objects within two levels of the root, if it is long enough to shorten. */
function mainArray(v: unknown, depth = 0): unknown[] | null {
  let best: unknown[] | null = null;
  const consider = (a: unknown[] | null) => {
    if (a && (!best || a.length > best.length)) best = a;
  };
  if (Array.isArray(v)) {
    const sample = v.slice(0, 50);
    if (
      v.length > MAX_ITEMS &&
      sample.filter((x) => x && typeof x === "object" && !Array.isArray(x)).length >= sample.length * 0.8
    )
      consider(v);
    if (depth < 2) for (const x of sample) consider(mainArray(x, depth + 1));
  } else if (v && typeof v === "object" && depth < 2) {
    for (const x of Object.values(v)) consider(mainArray(x, depth + 1));
  }
  return best;
}

/**
 * Keep every key. The longest array of objects keeps its error items, items matching the tool
 * call's intent or pattern, outliers and a head sample, sized to the budget (crush.ts). Other
 * arrays over 20 items keep the first 3 and the last, with a count of what was skipped; strings
 * over 600 characters are cut with their length stated.
 */
export const json: Extractor = {
  id: "json",
  detect: ({ text }) => {
    const t = text.trimStart();
    if (!(t.startsWith("{") || t.startsWith("[")) || text.length > 16 * 1024 * 1024) return 0;
    try {
      JSON.parse(text);
      return 90;
    } catch {
      return 0;
    }
  },
  extract({ text, intent, pattern, budget }) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    let items = 0;
    let arrays = 0;
    let strings = 0;
    const cutStr = (v: unknown) =>
      typeof v === "string" && v.length > MAX_STRING
        ? `${v.slice(0, MAX_STRING)}… (+${v.length - MAX_STRING} chars)`
        : v;
    const main = mainArray(value);
    const mainUniform = main ? flatSchema(main) : null;
    const isRootMain = Array.isArray(value) && main === value;
    if (main && mainUniform && main.length <= MAX_LOSSLESS_ROWS) {
      const tab = encodeTabular(main, mainUniform, cutStr);
      const prettyLen = byteLength(JSON.stringify(value, null, 1));
      const sketch = `shape: ${shape(value)}`;
      if (isRootMain) {
        const body = `${tab}\n${sketch}`;
        if (byteLength(tab) <= budget && byteLength(tab) <= prettyLen * 0.7) {
          return {
            extractor: "json",
            body,
            dropped: ["indentation", "repeated object keys (lossless tabular encoding)"],
            keptVerbatim: false,
          };
        }
      } else {
        const reduceOuter = (v: unknown): unknown => {
          if (v === main) return `[${main.length} rows in schema below]`;
          if (Array.isArray(v)) {
            if (v.length <= MAX_ITEMS) return v.map(reduceOuter);
            return [
              ...v.slice(0, KEEP_HEAD).map(reduceOuter),
              `… ${v.length - KEEP_HEAD - 1} more …`,
              reduceOuter(v[v.length - 1]),
            ];
          }
          if (v && typeof v === "object")
            return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, reduceOuter(x)]));
          return cutStr(v);
        };
        const outerStr = JSON.stringify(reduceOuter(value), null, 1);
        const body = `${outerStr}\n${tab}\n${sketch}`;
        if (byteLength(body) <= budget && byteLength(body) <= prettyLen * 0.7) {
          return {
            extractor: "json",
            body,
            dropped: ["indentation", "repeated object keys (lossless tabular encoding)"],
            keptVerbatim: false,
          };
        }
      }
    }
    let crushed: ReturnType<typeof crushArray> | null = null;
    const reduce = (v: unknown): unknown => {
      if (Array.isArray(v)) {
        if (v === main && crushed) {
          return mainUniform
            ? `[${main.length} rows; kept ${crushed.kept.length} in schema below]`
            : renderCrushed(crushed, v.length);
        }
        if (v.length <= MAX_ITEMS) return v.map(reduce);
        arrays++;
        items += v.length - KEEP_HEAD - 1;
        return [
          ...v.slice(0, KEEP_HEAD).map(reduce),
          `… ${v.length - KEEP_HEAD - 1} more items (indexes ${KEEP_HEAD}-${v.length - 2}) …`,
          reduce(v[v.length - 1]),
        ];
      }
      if (v && typeof v === "object")
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, reduce(x)]));
      if (typeof v === "string" && v.length > MAX_STRING) {
        strings++;
        return `${v.slice(0, MAX_STRING)}… (+${v.length - MAX_STRING} chars)`;
      }
      return v;
    };
    if (main) {
      // Joined names ("cross-spawn", "src/app.ts") are stronger anchors than their parts.
      const joined = (s?: string) =>
        s?.toLowerCase().match(/[\p{L}\p{N}_]+(?:[-./:@][\p{L}\p{N}_]+)+/gu) ?? [];
      const anchors = [
        ...joined(intent),
        ...joined(pattern),
        ...intentTerms(intent, true),
        ...(pattern ? queryTerms(pattern).filter((t) => t.length >= 3) : []),
      ];
      crushed = crushArray(main, { anchors, budget: Math.max(512, budget - 256), reduce });
    }
    const reduced = reduce(value);
    const tabDoc =
      crushed && mainUniform
        ? encodeTabular(
            crushed.kept.map((k) => k.value),
            mainUniform,
            cutStr,
            crushed.kept.map((k) => k.index),
          )
        : null;
    const doc = tabDoc
      ? isRootMain
        ? tabDoc
        : `${JSON.stringify(reduced, null, 1)}\n${tabDoc}`
      : JSON.stringify(reduced, null, 1);
    const sketch = `shape: ${shape(value)}`;
    // With a crushed array the kept items come first and the shape last: an over-budget body is cut
    // from the end, and the items are what the task needs (ADR 0022's JSON loss).
    const body = crushed
      ? [crushed.summary && `items: ${crushed.summary}`, doc, sketch].filter(Boolean).join("\n")
      : `${sketch}\n${doc}`;
    return {
      extractor: "json",
      body: crushed && byteLength(body) > budget ? body.slice(0, body.length - sketch.length - 1) : body,
      dropped: compact([
        crushed && main && describeCrush(crushed, main.length),
        items > 0 && `${plural(items, "array item")} from ${plural(arrays, "long array")}`,
        strings > 0 && `the tails of ${plural(strings, "long string")}`,
        "indentation",
      ]),
      keptVerbatim: !!crushed && crushed.errors > 0,
    };
  },
};
