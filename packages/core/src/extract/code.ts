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

interface LexState {
  mode: "code" | "sq" | "dq" | "tpl" | "block_comment";
  depth: number;
  tplStack: number[];
  canRegex: boolean;
}

const REGEX_KW = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
]);

function scanCodeLine(
  line: string,
  st: LexState,
  onBrace?: (ch: "{" | "}", depthAfter: number, sawSemi: boolean) => boolean | undefined,
): boolean {
  let sawSemi = false;
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i]!;
    if (st.mode === "block_comment") {
      if (ch === "*" && line[i + 1] === "/") {
        st.mode = "code";
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (st.mode === "sq" || st.mode === "dq") {
      const q = st.mode === "sq" ? "'" : '"';
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === q) st.mode = "code";
      i++;
      continue;
    }
    if (st.mode === "tpl") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        st.mode = "code";
        i++;
        continue;
      }
      if (ch === "$" && line[i + 1] === "{") {
        st.tplStack.push(st.depth);
        st.mode = "code";
        st.canRegex = true;
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    // st.mode === "code"
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break; // line comment
    if (ch === "/" && line[i + 1] === "*") {
      st.mode = "block_comment";
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      st.mode = ch === "'" ? "sq" : ch === '"' ? "dq" : "tpl";
      st.canRegex = false;
      i++;
      continue;
    }
    if (ch === "/" && st.canRegex) {
      i++;
      let inClass = false;
      while (i < n) {
        const rc = line[i]!;
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]" && inClass) inClass = false;
        else if (rc === "/" && !inClass) {
          i++;
          break;
        }
        i++;
      }
      st.canRegex = false;
      continue;
    }
    if (ch === "{") {
      st.depth++;
      st.canRegex = true;
      if (onBrace?.("{", st.depth, sawSemi)) return true;
      i++;
      continue;
    }
    if (ch === "}") {
      if (st.tplStack.length > 0 && st.depth === st.tplStack[st.tplStack.length - 1]) {
        st.tplStack.pop();
        st.mode = "tpl";
        st.canRegex = false;
      } else {
        st.depth = Math.max(0, st.depth - 1);
        st.canRegex = true;
        if (onBrace?.("}", st.depth, sawSemi)) return true;
      }
      i++;
      continue;
    }
    if (ch === ";") {
      sawSemi = true;
      st.canRegex = true;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[\w$]/.test(line[i]!)) i++;
      st.canRegex = REGEX_KW.has(line.slice(start, i));
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < n && /[\w.]/.test(line[i]!)) i++;
      st.canRegex = false;
      continue;
    }
    st.canRegex = ch !== ")" && ch !== "]";
    i++;
  }
  return false;
}

/** Find brace-delimited function/method bodies longer than `minLines` using a lexer-safe scanner. */
function braceBlocks(ls: string[], minLines: number): Range[] {
  const ranges: Range[] = [];
  const st: LexState = { mode: "code", depth: 0, tplStack: [], canRegex: true };
  let i = 0;
  while (i < ls.length) {
    const l = ls[i]!;
    const isHead =
      st.mode === "code" &&
      (BLOCK_HEAD.test(l) || /^\s*(const|let|var)\s+\w+\s*=\s*(async\s*)?\([^)]*\)\s*=>\s*\{/.test(l));
    if (!isHead) {
      st.canRegex = true;
      scanCodeLine(l, st);
      i++;
      continue;
    }
    let openLine = -1;
    let targetDepth = -1;
    let closeLine = -1;
    let aborted = false;
    const lookLimit = Math.min(ls.length, i + 4);
    for (let k = i; k < ls.length; k++) {
      if (openLine < 0 && k >= lookLimit) break;
      st.canRegex = true;
      const done = scanCodeLine(ls[k]!, st, (ch, depthAfter, sawSemi) => {
        if (openLine < 0) {
          if (sawSemi) {
            aborted = true;
            return true;
          }
          if (ch === "{") {
            openLine = k;
            targetDepth = depthAfter - 1;
          }
          return false;
        }
        if (ch === "}" && depthAfter === targetDepth) {
          closeLine = k;
          return true;
        }
        return false;
      });
      if (aborted || closeLine >= 0) {
        if (closeLine > openLine + minLines) {
          ranges.push({ from: openLine + 1, to: closeLine - 1 });
        }
        i = (aborted || closeLine < 0 ? k : closeLine) + 1;
        break;
      }
      if (openLine < 0 && k + 1 >= lookLimit) {
        i = k + 1;
        break;
      }
      if (done) {
        i = k + 1;
        break;
      }
      if (k === ls.length - 1) i = ls.length;
    }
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
  const CONTROL_FLOW =
    /^\s*(if\b|else\b|for\b|while\b|switch\b|case\b|try\b|catch\b|finally\b|return\b|throw\b|await\b|yield\b|elif\b|except\b|raise\b|with\b|\})/;
  type Tier = "full" | "skeleton" | "signature";

  const blocks = rawBlocks.filter((b, idx) => idx === 0 || b.from > rawBlocks[idx - 1]!.to);
  const docStarts = new Map<number, number>();
  const matchesBlock = blocks.map((b) => {
    const bodyText = ls
      .slice(b.from, b.to + 1)
      .join("\n")
      .toLowerCase();
    return terms.some((t) => bodyText.includes(t));
  });
  const tiers: Tier[] = matchesBlock.map((m) => (m ? "full" : "signature"));

  // Compute Python docstring end line once per block
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx]!;
    let start = b.from;
    if (py && start <= b.to && /^\s*("""|''')/.test(ls[start]!)) {
      const q = ls[start]!.trimStart().slice(0, 3);
      start++;
      if (!ls[start - 1]!.trim().slice(3).includes(q)) {
        while (start <= b.to && !ls[start]!.includes(q)) start++;
        if (start <= b.to) start++;
      }
    }
    docStarts.set(idx, start);
  }

  const renderWithTiers = () => {
    const out: string[] = [];
    let collapsedBlocks = 0;
    let collapsedLines = 0;
    let cursor = 0;

    for (let idx = 0; idx < blocks.length; idx++) {
      const b = blocks[idx]!;
      if (b.from < cursor) continue;
      for (let i = cursor; i < b.from; i++) out.push(ls[i]!);

      const tier = tiers[idx]!;
      if (tier === "full") {
        for (let i = b.from; i <= b.to; i++) out.push(ls[i]!);
        cursor = b.to + 1;
        continue;
      }

      const start = docStarts.get(idx) ?? b.from;
      for (let i = b.from; i < start; i++) out.push(ls[i]!);

      if (tier === "skeleton") {
        let gap = 0;
        let gapStart = start;
        let blockCollapsed = 0;
        const flushGap = (endIdx: number) => {
          if (gap >= 2) {
            const pad = ls[gapStart]?.match(/^\s*/)?.[0] ?? "  ";
            out.push(
              py
                ? `${pad}# … ${gap} lines (L${gapStart + 1}–L${endIdx + 1}) …`
                : `${pad}/* … ${gap} lines (L${gapStart + 1}–L${endIdx + 1}) … */`,
            );
            blockCollapsed += gap;
          } else {
            for (let k = gapStart; k <= endIdx; k++) out.push(ls[k]!);
          }
          gap = 0;
        };
        for (let i = start; i <= b.to; i++) {
          const cur = ls[i]!;
          const low = cur.toLowerCase();
          const keep = keepLine(cur) || CONTROL_FLOW.test(cur) || terms.some((t) => low.includes(t));
          if (keep) {
            if (gap > 0) flushGap(i - 1);
            out.push(cur);
          } else {
            if (gap === 0) gapStart = i;
            gap++;
          }
        }
        if (gap > 0) flushGap(b.to);
        if (blockCollapsed > 0) {
          collapsedBlocks++;
          collapsedLines += blockCollapsed;
        }
        cursor = b.to + 1;
        continue;
      }

      // tier === "signature"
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
    return { body: out.join("\n"), collapsedBlocks, collapsedLines };
  };

  let rendered = renderWithTiers();
  // 3-tier budget-aware folding: full -> control-flow skeleton -> signature.
  if (opts.budget && byteLength(rendered.body) > opts.budget) {
    const bySize = blocks
      .map((b, idx) => ({ idx, span: b.to - b.from }))
      .sort((a, b) => b.span - a.span || a.idx - b.idx);
    for (const targetTier of ["skeleton", "signature"] as const) {
      const fromTier: Tier = targetTier === "skeleton" ? "full" : "skeleton";
      for (const { idx } of bySize) {
        if (byteLength(rendered.body) <= opts.budget) break;
        if (tiers[idx] !== fromTier) continue;
        tiers[idx] = targetTier;
        rendered = renderWithTiers();
      }
      if (byteLength(rendered.body) <= opts.budget) break;
    }
  }

  if (!rendered.collapsedBlocks) return null;
  if (opts.budget && byteLength(rendered.body) > byteLength(text) * 0.9) return null;
  return {
    body: rendered.body,
    collapsedBlocks: rendered.collapsedBlocks,
    collapsedLines: rendered.collapsedLines,
    totalLines: ls.length,
  };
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
