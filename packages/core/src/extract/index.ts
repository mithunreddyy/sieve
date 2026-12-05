import { isErrorLine } from "../errors.ts";
import { byteLength } from "../text.ts";
import { code } from "./code.ts";
import { DIAGNOSTIC_EXTRACTORS } from "./diagnostics.ts";
import { GIT_EXTRACTORS } from "./git.ts";
import { html } from "./html.ts";
import { json } from "./json.ts";
import { logs } from "./logs.ts";
import { pkg } from "./packages.ts";
import { prose } from "./prose.ts";
import { repeats } from "./repeats.ts";
import { searchResults } from "./search.ts";
import { table } from "./table.ts";
import { TEST_EXTRACTORS } from "./tests.ts";
import type { ExtractInput, Extraction, Extractor } from "./types.ts";

export { compressCode } from "./code.ts";
export { htmlToMarkdown } from "./html.ts";
export type { ExtractInput, Extraction, Extractor } from "./types.ts";

/** Registry order breaks detection ties: specific formats before generic ones. */
export const EXTRACTORS: Extractor[] = [
  ...TEST_EXTRACTORS,
  ...DIAGNOSTIC_EXTRACTORS,
  ...GIT_EXTRACTORS,
  pkg,
  json,
  html,
  searchResults,
  logs,
  table,
  code,
  repeats,
  prose, // last: structured Markdown / RAG chunks / documentation when nothing more specific applies
];

/** Below this confidence an extractor is not used. */
export const MIN_CONFIDENCE = 50;

/** Candidates in the order they will be tried. Deterministic. */
export function candidates(input: ExtractInput): Array<{ ex: Extractor; score: number }> {
  return EXTRACTORS.map((ex, i) => ({ ex, i, score: ex.detect(input) }))
    .filter((c) => c.score >= MIN_CONFIDENCE)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ ex, score }) => ({ ex, score }));
}

function scaledBudget(base: number, extractorId: string, scales?: Readonly<Record<string, number>>): number {
  const raw = scales?.[extractorId];
  if (raw === undefined || !Number.isFinite(raw)) return base;
  return Math.round(base * Math.min(3, Math.max(0.5, raw)));
}

/**
 * Run the best extractor that parses the input. If its body is over budget it is cut at a
 * whole line, except that bodies with kept failures may grow to 3× the budget, and any
 * error lines past the cut are still listed (errors are never cut).
 */
export function runExtractors(input: ExtractInput): Extraction | null {
  for (const { ex } of candidates(input)) {
    const exBudget = scaledBudget(input.budget, ex.id, input.budgetScales);
    const r = ex.extract(exBudget === input.budget ? input : { ...input, budget: exBudget });
    if (!r?.body.trim()) continue;
    let limit = r.keptVerbatim ? exBudget * 3 : exBudget;
    const hasMax = input.maxBodyBytes !== undefined && Number.isFinite(input.maxBodyBytes);
    if (hasMax) limit = Math.min(limit, Math.max(256, Math.floor(input.maxBodyBytes!)));
    if (byteLength(r.body) <= limit) return r;
    const ls = r.body.split("\n");
    const bodyLimit = hasMax ? Math.max(128, limit - 96) : limit;
    const keep: string[] = [];
    let used = 0;
    let i = 0;
    // A first line longer than the whole budget (a flattened document, a long shape summary) gets a
    // third of it, so the lines after it, usually the actual values, still fit. Found: a JSON receipt
    // whose body was empty, then one that held only a key list. The whole line is in the archive.
    let firstCut = "";
    if (ls.length && byteLength(ls[0]!) + 1 > bodyLimit) {
      const head = Buffer.from(ls[0]!, "utf8")
        .subarray(0, Math.floor(bodyLimit / 3))
        .toString("utf8")
        .replace(/\uFFFD$/, "");
      keep.push(`${head}…`);
      used = byteLength(head) + 4;
      firstCut = ` (first line cut at ${Math.floor(bodyLimit / 3)} bytes)`;
      i = 1;
    }
    for (; i < ls.length && used + byteLength(ls[i]!) + 1 <= bodyLimit; i++) {
      keep.push(ls[i]!);
      used += byteLength(ls[i]!) + 1;
    }
    const errs = ls
      .slice(i)
      .filter((l) => isErrorLine(l))
      .slice(0, 60);
    keep.push(
      `… extractor output cut at ${Math.round(limit / 1024)} KB${firstCut} (${ls.length - i} more lines in the archive)`,
    );
    if (errs.length)
      keep.push("error lines after the cut:", ...errs.map((l) => `  ${l.trim().slice(0, 300)}`));
    return {
      ...r,
      body: keep.join("\n"),
      dropped: [...r.dropped, `${ls.length - i} lines past the ${Math.round(limit / 1024)} KB budget`],
    };
  }
  return null;
}
