import { isErrorLine } from "../errors.ts";
import { crushArray, describeCrush } from "./crush.ts";
import type { Extractor } from "./types.ts";
import { compact, lines, plural } from "./util.ts";

type Delim = "," | "\t" | "|";

function splitRow(line: string, d: Delim): string[] {
  if (d === "|") {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    return trimmed.split("|").map((c) => c.trim());
  }
  if (d === "\t") return line.split("\t").map((c) => c.trim());
  // CSV with simple quoted-field handling
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else inQ = !inQ;
    } else if (ch === "," && !inQ) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function detectDelimiter(ls: string[]): { delim: Delim; cols: number } | null {
  if (ls.length < 20) return null;
  const sample = ls.slice(0, 60);
  for (const delim of ["\t", "|", ","] as const) {
    const counts = new Map<number, number>();
    for (const l of sample) {
      if (delim === "|" && /^[\s|:-]+$/.test(l)) continue;
      if (!l.includes(delim)) continue;
      const c = splitRow(l, delim).length;
      if (c >= 3) counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    let bestCols = 0;
    let bestHits = 0;
    for (const [cols, hits] of counts) {
      if (hits > bestHits) {
        bestCols = cols;
        bestHits = hits;
      }
    }
    if (bestCols >= 3 && bestHits >= sample.length * 0.75) return { delim, cols: bestCols };
  }
  return null;
}

function parseScalar(s: string): string | number | boolean | null {
  if (s === "" || s === "null" || s === "NULL") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

/**
 * CSV / TSV / Markdown-table extractor: summarizes columns and keeps header, errors,
 * intent matches, outliers, change-points, head, and tail within budget.
 */
export const table: Extractor = {
  id: "table",
  detect: ({ text }) => {
    const ls = lines(text).filter((l) => l.trim());
    const hit = detectDelimiter(ls);
    if (!hit) return 0;
    const head = ls[0]?.trimStart() ?? "";
    // Timestamped CSV/TSV/pipe tables with a structured header row outrank log clustering (92).
    if (
      !head.startsWith("{") &&
      !/^\d{4}-\d{2}-\d{2}/.test(head) &&
      splitRow(head, hit.delim).length === hit.cols
    ) {
      return 93;
    }
    return 75;
  },
  extract({ text, budget, intent, pattern }) {
    const ls = lines(text).filter((l) => l.trim());
    const hit = detectDelimiter(ls);
    if (!hit) return null;
    const dataLines = hit.delim === "|" ? ls.filter((l) => !/^[\s|:-]+$/.test(l)) : ls;
    if (dataLines.length < 10) return null;
    const header = splitRow(dataLines[0]!, hit.delim);
    if (header.length !== hit.cols) return null;

    const objs: Array<Record<string, unknown>> = [];
    const rawRows: string[] = [];
    for (let i = 1; i < dataLines.length; i++) {
      const cells = splitRow(dataLines[i]!, hit.delim);
      if (cells.length !== hit.cols) continue;
      const obj: Record<string, unknown> = {};
      for (let c = 0; c < header.length; c++) obj[header[c]!] = parseScalar(cells[c] ?? "");
      objs.push(obj);
      rawRows.push(dataLines[i]!);
    }
    if (objs.length < 10) return null;

    const anchors = [intent, pattern]
      .filter(Boolean)
      .flatMap((s) => s!.toLowerCase().split(/[^\p{L}\p{N}_-]+/u))
      .filter((w) => w.length >= 2);
    const crushed = crushArray(objs, {
      anchors,
      budget: Math.max(512, budget - 256),
      reduce: (v) => v,
    });

    const keptLines: string[] = [
      `table (${plural(objs.length, "row")}, ${hit.cols} columns): ${header.join(` ${hit.delim === "\t" ? "\\t" : hit.delim} `)}`,
      ...(crushed.summary ? [`summary: ${crushed.summary}`] : []),
      dataLines[0]!,
    ];
    let next = 0;
    for (const k of crushed.kept) {
      if (k.index > next) keptLines.push(`… ${k.index - next} rows (rows ${next + 1}-${k.index}) …`);
      keptLines.push(`R${k.index + 1}: ${rawRows[k.index]}`);
      next = k.index + 1;
    }
    if (next < objs.length)
      keptLines.push(`… ${objs.length - next} rows (rows ${next + 1}-${objs.length}) …`);

    return {
      extractor: "table",
      body: keptLines.join("\n"),
      dropped: compact([describeCrush(crushed, objs.length)]),
      keptVerbatim: crushed.errors > 0 || rawRows.some((r) => isErrorLine(r)),
    };
  },
};
