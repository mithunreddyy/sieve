import { isErrorLine } from "../errors.ts";
import { queryTerms } from "../search.ts";
import { byteLength } from "../text.ts";
import type { Extractor } from "./types.ts";
import { compact, lines, plural } from "./util.ts";

const CODE_START =
  /^\s*(import\s+|export\s+|from\s+\S+\s+import\s+|package\s+\w|use\s+\w|using\s+|#include\s+|(pub\s+)?(async\s+)?(function\*?|def|fn|func|class|interface|type|enum|struct|trait|impl)\s+\w)/;
const BLOCK_HEAD =
  /^\s*(export\s+(default\s+)?)?(public|private|protected|static|async|pub(\([^)]+\))?\s+)?(function\*?|def|fn|func|class|interface|struct|impl|enum)\b/;

function isPython(ls: string[]): boolean {
  let py = 0;
  for (const l of ls.slice(0, 80)) {
    if (/^\s*(def |class |from \S+ import )/.test(l) && l.trimEnd().endsWith(":")) py++;
  }
  return py >= 2;
}

interface Range {
  from: number; // 0-based inclusive
  to: number; // 0-based inclusive
}

/** Find brace-delimited function/method bodies longer than `minLines`. */
function braceBlocks(ls: string[], minLines: number): Range[] {
  const ranges: Range[] = [];
  let i = 0;
  while (i < ls.length) {
    const l = ls[i]!;
    if (!BLOCK_HEAD.test(l) && !/^\s*(const|let|var)\s+\w+\s*=\s*(async\s*)?\([^)]*\)\s*=>\s*\{/.test(l)) {
      i++;
      continue;
    }
    // Look ahead at most 4 lines for opening '{'
    let openLine = -1;
    for (let k = i; k < Math.min(ls.length, i + 4); k++) {
      if (ls[k]!.includes("{")) {
        openLine = k;
        break;
      }
      if (ls[k]!.trimEnd().endsWith(";")) break;
    }
    if (openLine < 0) {
      i++;
      continue;
    }
    let depth = 0;
    let closeLine = -1;
    for (let k = openLine; k < ls.length; k++) {
      for (const ch of ls[k]!) {
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            closeLine = k;
            break;
          }
        }
      }
      if (closeLine >= 0) break;
    }
    if (closeLine > openLine + minLines) {
      ranges.push({ from: openLine + 1, to: closeLine - 1 });
      i = closeLine + 1;
      continue;
    }
    i++;
  }
  return ranges;
}

/** Find Python indent-delimited def/class bodies longer than `minLines`. */
function pythonBlocks(ls: string[], minLines: number): Range[] {
  const ranges: Range[] = [];
  const indent = (s: string) => s.length - s.trimStart().length;
  let i = 0;
  while (i < ls.length) {
    const l = ls[i]!;
    if (!/^\s*(async\s+)?(def|class)\s+\w+.*:\s*(#.*)?$/.test(l)) {
      i++;
      continue;
    }
    const base = indent(l);
    let end = i;
    for (let k = i + 1; k < ls.length; k++) {
      const cur = ls[k]!;
      if (!cur.trim()) {
        end = k;
        continue;
      }
      if (indent(cur) <= base) break;
      end = k;
    }
    while (end > i && !ls[end]!.trim()) end--;
    if (end > i + minLines) {
      ranges.push({ from: i + 1, to: end });
      i = end + 1;
      continue;
    }
    i++;
  }
  return ranges;
}

export interface CodeCompressionResult {
  body: string;
  collapsedBlocks: number;
  collapsedLines: number;
  totalLines: number;
}

/**
 * AST/structural code skeleton compressor (Headroom CodeCompressor equivalent, O(N) single-pass):
 * keeps imports, types, signatures, doc comments, error/TODO lines, short bodies, and blocks matching
 * `intent`/`pattern`; collapses long non-matching implementation bodies with exact line numbers.
 */
export function compressCode(
  text: string,
  opts: { budget?: number; intent?: string; pattern?: string; minBodyLines?: number } = {},
): CodeCompressionResult | null {
  const ls = lines(text);
  if (ls.length < 30) return null;
  const py = isPython(ls);
  const minLines = opts.minBodyLines ?? 8;
  const rawBlocks = py ? pythonBlocks(ls, minLines) : braceBlocks(ls, minLines);
  if (!rawBlocks.length) return null;

  const terms = [opts.intent, opts.pattern]
    .filter(Boolean)
    .flatMap((s) => queryTerms(s!))
    .filter((t) => t.length >= 3);

  const keepLine = (l: string) => isErrorLine(l) || /\b(TODO|FIXME|NOTE|HACK)\b/.test(l);

  const out: string[] = [];
  let collapsedBlocks = 0;
  let collapsedLines = 0;
  let cursor = 0;

  for (const b of rawBlocks) {
    if (b.from < cursor) continue;
    for (let i = cursor; i < b.from; i++) out.push(ls[i]!);

    const bodySlice = ls.slice(b.from, b.to + 1);
    const bodyText = bodySlice.join("\n").toLowerCase();
    const matchesIntent = terms.some((t) => bodyText.includes(t));
    if (matchesIntent) {
      for (const l of bodySlice) out.push(l);
      cursor = b.to + 1;
      continue;
    }

    // Keep docstring if Python first line is a triple-quoted string, plus any error/TODO lines inside.
    let start = b.from;
    if (py && /^\s*("""|''')/.test(ls[start]!)) {
      const q = ls[start]!.trimStart().slice(0, 3);
      out.push(ls[start]!);
      start++;
      if (!ls[start - 1]!.trim().slice(3).includes(q)) {
        while (start <= b.to && !ls[start]!.includes(q)) {
          out.push(ls[start]!);
          start++;
        }
        if (start <= b.to) out.push(ls[start++]!);
      }
    }

    const important = ls.slice(start, b.to + 1).filter(keepLine);
    const droppedHere = b.to - start + 1 - important.length;
    if (droppedHere >= minLines) {
      const pad = ls[start]?.match(/^\s*/)?.[0] ?? "  ";
      const marker = py
        ? `${pad}# … ${droppedHere} lines (L${start + 1}–L${b.to + 1}) …`
        : `${pad}/* … ${droppedHere} lines (L${start + 1}–L${b.to + 1}) … */`;
      out.push(marker);
      for (const imp of important.slice(0, 5)) out.push(imp);
      collapsedBlocks++;
      collapsedLines += droppedHere;
    } else {
      for (let i = start; i <= b.to; i++) out.push(ls[i]!);
    }
    cursor = b.to + 1;
  }
  for (let i = cursor; i < ls.length; i++) out.push(ls[i]!);

  if (!collapsedBlocks) return null;
  const body = out.join("\n");
  if (opts.budget && byteLength(body) > byteLength(text) * 0.9) return null;
  return { body, collapsedBlocks, collapsedLines, totalLines: ls.length };
}

export const code: Extractor = {
  id: "code",
  detect: ({ text, command, toolName }) => {
    const ls = lines(text);
    if (ls.length < 40) return 0;
    // Do not steal git diffs, grep matches, or JSON
    if (/^\s*[{[]/.test(text)) return 0;
    let decls = 0;
    let braces = 0;
    for (const l of ls.slice(0, 120)) {
      if (CODE_START.test(l)) decls++;
      if (l.includes("{") || l.includes("}") || /:\s*$/.test(l)) braces++;
    }
    if (decls < 3 || braces < 6) return 0;
    return toolName === "Read" || /\b(cat|head|tail|sed|git show)\b/.test(command ?? "") ? 70 : 65;
  },
  extract({ text, budget, intent, pattern }) {
    const res = compressCode(text, {
      budget,
      ...(intent ? { intent } : {}),
      ...(pattern ? { pattern } : {}),
    });
    if (!res) return null;
    return {
      extractor: "code",
      body: res.body,
      dropped: compact([
        `${plural(res.collapsedLines, "implementation line")} across ${plural(res.collapsedBlocks, "block")} (signatures and line ranges kept)`,
      ]),
      keptVerbatim: false,
    };
  },
};
