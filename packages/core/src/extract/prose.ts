import { isErrorLine } from "../errors.ts";
import { bm25Lines, lineTerms } from "../rank.ts";
import { queryTerms } from "../search.ts";
import { byteLength } from "../text.ts";
import type { Extractor } from "./types.ts";
import { compact, lines, plural } from "./util.ts";

const HEADING = /^#{1,6}\s+\S/;
const CHUNK_SEP = /^(---|===|\[Chunk \d+\]|<document\b|Source:\s)/i;
const BOILERPLATE =
  /^(copyright|all rights reserved|subscribe|cookie|privacy policy|terms of service|table of contents|skip to (main )?content|last updated|table of contents)\b/i;

interface Unit {
  index: number;
  startLine: number; // 1-based
  endLine: number;
  text: string;
  isHeading: boolean;
  isCode: boolean;
  hasError: boolean;
  normKey: string;
  shingles: Set<number>;
}

function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function shingleSet(text: string): Set<number> {
  const words = lineTerms(text, false);
  const out = new Set<number>();
  if (words.length < 3) {
    if (words.length) out.add(fnv(words.join(" ")));
    return out;
  }
  for (let i = 0; i <= words.length - 3; i++) {
    out.add(fnv(`${words[i]} ${words[i + 1]} ${words[i + 2]}`));
  }
  return out;
}

function jaccard(a: Set<number>, b: Set<number>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function splitUnits(ls: string[]): Unit[] {
  const units: Unit[] = [];
  let buf: string[] = [];
  let start = 1;
  let inCode = false;

  const flush = (endLine: number, isHeading = false, isCode = false) => {
    if (!buf.length) return;
    const text = buf.join("\n");
    if (text.trim()) {
      const normKey = text.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
      units.push({
        index: units.length,
        startLine: start,
        endLine,
        text,
        isHeading,
        isCode,
        hasError: buf.some((l) => isErrorLine(l)),
        normKey,
        shingles: shingleSet(text),
      });
    }
    buf = [];
  };

  for (let i = 0; i < ls.length; i++) {
    const l = ls[i]!;
    if (/^\s*(```|~~~)/.test(l)) {
      if (!inCode) {
        flush(i);
        start = i + 1;
        buf = [l];
        inCode = true;
      } else {
        buf.push(l);
        flush(i + 1, false, true);
        inCode = false;
        start = i + 2;
      }
      continue;
    }
    if (inCode) {
      buf.push(l);
      continue;
    }
    if (HEADING.test(l) || CHUNK_SEP.test(l)) {
      flush(i);
      start = i + 1;
      buf = [l];
      flush(i + 1, HEADING.test(l), false);
      start = i + 2;
      continue;
    }
    if (!l.trim()) {
      flush(i);
      start = i + 2;
      continue;
    }
    if (!buf.length) start = i + 1;
    buf.push(l);
  }
  flush(ls.length, false, inCode);
  return units;
}

/**
 * Local RAG chunk, Markdown, and documentation compressor:
 * 1. Deduplicates exact & near-duplicate chunks/paragraphs (`>= 85%` 3-gram Jaccard overlap).
 * 2. Preserves headings, chunk boundaries, and error/warning lines.
 * 3. Ranks remaining units by query BM25 (when `intent`/`pattern` given) + information density,
 *    keeping the highest-value units in original reading order within `budget`.
 */
export const prose: Extractor = {
  id: "prose",
  detect: ({ text }) => {
    const ls = lines(text);
    if (ls.length < 25 || byteLength(text) < 2500) return 0;
    const headings = ls.filter((l) => HEADING.test(l)).length;
    const chunks = ls.filter((l) => CHUNK_SEP.test(l)).length;
    if (headings >= 2 || chunks >= 3) return 58;
    const nonEmpty = ls.filter((l) => l.trim());
    const avgLen = nonEmpty.reduce((n, l) => n + l.length, 0) / Math.max(1, nonEmpty.length);
    return nonEmpty.length >= 20 && avgLen >= 55 ? 52 : 0;
  },
  extract({ text, budget, intent, pattern }) {
    const ls = lines(text);
    const units = splitUnits(ls);
    if (units.length < 6) return null;

    // 1. Deduplicate exact and near-duplicate paragraphs/chunks (first wins).
    const kept: Unit[] = [];
    const dupCounts = new Map<number, number>();
    const seenKeys = new Map<string, number>();
    for (const u of units) {
      if (u.isHeading) {
        kept.push(u);
        continue;
      }
      const exactIdx = seenKeys.get(u.normKey);
      if (exactIdx !== undefined) {
        dupCounts.set(exactIdx, (dupCounts.get(exactIdx) ?? 0) + 1);
        continue;
      }
      let nearIdx: number | undefined;
      if (u.shingles.size >= 6) {
        // Check recent unique units to keep O(N) bounded.
        for (let k = Math.max(0, kept.length - 60); k < kept.length; k++) {
          const prev = kept[k]!;
          if (!prev.isHeading && jaccard(u.shingles, prev.shingles) >= 0.85) {
            nearIdx = prev.index;
            break;
          }
        }
      }
      if (nearIdx !== undefined) {
        dupCounts.set(nearIdx, (dupCounts.get(nearIdx) ?? 0) + 1);
        continue;
      }
      seenKeys.set(u.normKey, u.index);
      kept.push(u);
    }

    // 2. Score units by BM25 query match + structural/information density.
    const terms = [intent, pattern]
      .filter(Boolean)
      .flatMap((s) => queryTerms(s!))
      .filter((t) => t.length >= 3);
    const bm = terms.length
      ? bm25Lines(
          kept.map((u) => u.text),
          terms,
          { splitIdentifiers: true },
        )
      : null;

    // Track parent heading index for each unit so orphan headings of deduplicated/pruned
    // sections are omitted while kept sections retain their parent heading cleanly.
    const parentHeading = new Array<number>(kept.length).fill(-1);
    let lastH = -1;
    for (let idx = 0; idx < kept.length; idx++) {
      if (kept[idx]!.isHeading) lastH = idx;
      else parentHeading[idx] = lastH;
    }

    const baseRel = kept.map((u, idx) => {
      let s = bm ? bm[idx]! * 4 : 0;
      if (u.hasError) s += 100;
      if (u.isHeading) s += bm && bm[idx]! > 0 ? 30 : 2;
      if (u.isCode) s += 6;
      if (idx === 0 || idx === kept.length - 1) s += 5;
      if (/`[^`]+`|\d/.test(u.text)) s += 3;
      if (BOILERPLATE.test(u.text.trim())) s -= 20;
      const len = Math.max(40, byteLength(u.text));
      s += Math.min(4, u.shingles.size / (len / 20));
      return s;
    });

    const chosen = new Set<number>();
    let used = 0;
    const reserve = 240;
    const limit = Math.max(400, budget - reserve);
    const tryPick = (idx: number, force = false): boolean => {
      if (chosen.has(idx)) return true;
      const u = kept[idx]!;
      const b = byteLength(u.text) + 2;
      if (!force && used + b > limit) return false;
      chosen.add(idx);
      used += b;
      return true;
    };

    // 1. Honor all error units (and their section headings) plus headings explicitly matching query terms.
    for (let idx = 0; idx < kept.length; idx++) {
      const u = kept[idx]!;
      if (u.hasError) {
        const ph = parentHeading[idx]!;
        if (ph >= 0) tryPick(ph, true);
        tryPick(idx, true);
      } else if (u.isHeading && bm && bm[idx]! > 0) {
        tryPick(idx, false);
      }
    }

    // 2. Knapsack-constrained Submodular MMR over content units (penalizing 3-gram overlap with chosen units).
    const remaining = new Set<number>();
    const chosenContent: Unit[] = [];
    for (let idx = 0; idx < kept.length; idx++) {
      if (chosen.has(idx)) {
        if (!kept[idx]!.isHeading) chosenContent.push(kept[idx]!);
      } else if (!kept[idx]!.isHeading) {
        remaining.add(idx);
      }
    }

    const mmrLambda = 0.65;
    while (remaining.size > 0) {
      let bestIdx = -1;
      let bestGainPerCost = -Infinity;
      for (const idx of remaining) {
        const u = kept[idx]!;
        const ph = parentHeading[idx]!;
        const parentCost = ph >= 0 && !chosen.has(ph) ? byteLength(kept[ph]!.text) + 2 : 0;
        const unitCost = byteLength(u.text) + 2;
        if (used + unitCost + parentCost > limit) {
          // Prune items that cannot possibly fit under remaining budget unless a tiny parent-less unit could later.
          if (used + unitCost > limit) remaining.delete(idx);
          continue;
        }
        let maxSim = 0;
        // Compare against at most the 48 most recent chosen content units to keep runtime strictly linear.
        for (let k = Math.max(0, chosenContent.length - 48); k < chosenContent.length; k++) {
          const s = jaccard(u.shingles, chosenContent[k]!.shingles);
          if (s > maxSim) maxSim = s;
        }
        const rel = baseRel[idx]!;
        const penalty = mmrLambda * maxSim * Math.max(4, Math.abs(rel) + 4);
        const marginal = rel - penalty;
        const normCost = Math.max(12, (unitCost + parentCost) / 4);
        const densityScore = marginal / (terms.length > 0 ? Math.sqrt(normCost) : 1);
        if (densityScore > bestGainPerCost || (densityScore === bestGainPerCost && idx < bestIdx)) {
          bestGainPerCost = densityScore;
          bestIdx = idx;
        }
      }
      if (bestIdx === -1) break;
      remaining.delete(bestIdx);
      const ph = parentHeading[bestIdx]!;
      if (ph >= 0 && !chosen.has(ph)) tryPick(ph, false);
      if (tryPick(bestIdx, false)) chosenContent.push(kept[bestIdx]!);
    }

    // Fallback: if the document consists mostly of headings with few bodies and room remains, keep top headings.
    if (chosen.size === 0) {
      for (let idx = 0; idx < kept.length; idx++) {
        if (!tryPick(idx, false) && chosen.size > 0) break;
      }
    }
    if (chosen.size === kept.length && dupCounts.size === 0) return null;

    const out: string[] = [];
    let lastEnd = 0;
    let omittedLines = 0;
    for (let idx = 0; idx < kept.length; idx++) {
      if (!chosen.has(idx)) continue;
      const u = kept[idx]!;
      if (u.startLine > lastEnd + 1) {
        const gap = u.startLine - lastEnd - 1;
        omittedLines += gap;
        // Skip per-unit markers on tiny 1–3 line gaps (e.g. deduplicated single paragraphs);
        // emitting dozens of "… 2 lines omitted …" markers costs more tokens than the pruned text.
        if (gap >= 4) out.push(`… ${gap} lines omitted (L${lastEnd + 1}–L${u.startLine - 1}) …`);
      }
      const d = dupCounts.get(u.index);
      out.push(d ? `${u.text} [×${d + 1} similar occurrences]` : u.text);
      lastEnd = u.endLine;
    }
    if (lastEnd < ls.length) {
      const gap = ls.length - lastEnd;
      omittedLines += gap;
      if (gap >= 4) out.push(`… ${gap} lines omitted (L${lastEnd + 1}–L${ls.length}) …`);
    }

    const totalDups = [...dupCounts.values()].reduce((a, b) => a + b, 0);
    return {
      extractor: "prose",
      body: out.join("\n\n"),
      dropped: compact([
        totalDups > 0 && `${plural(totalDups, "duplicate chunk or paragraph")}`,
        omittedLines > 0 && `${plural(omittedLines, "low-salience line")}`,
      ]),
      keptVerbatim: kept.some((u, idx) => chosen.has(idx) && u.hasError),
    };
  },
};
