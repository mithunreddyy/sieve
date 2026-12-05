import { intentTerms } from "../intent.ts";
import { queryTerms } from "../search.ts";
import { byteLength } from "../text.ts";
import { crushArray, describeCrush, renderCrushed } from "./crush.ts";
import type { Extractor } from "./types.ts";
import { compact, plural } from "./util.ts";

const MAX_ITEMS = 20;
const KEEP_HEAD = 3;
const MAX_STRING = 600;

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
    const main = mainArray(value);
    let crushed: ReturnType<typeof crushArray> | null = null;
    const reduce = (v: unknown): unknown => {
      if (Array.isArray(v)) {
        if (v === main && crushed) return renderCrushed(crushed, v.length);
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
    const doc = JSON.stringify(reduced, null, 1);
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
