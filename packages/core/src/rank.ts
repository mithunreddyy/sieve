/**
 * BM25 over the lines (or items) of one tool output (ADR 0031): the one owner of "which lines match
 * these terms". Callers keep their own selection (top tie group, top N with context, any match).
 *
 *   score(line) = Σ_t idf(t) · tf·(k1+1) / (tf + k1·(1 − b + b·len/avglen))
 *   idf(t)      = ln(1 + (N − df + 0.5) / (df + 0.5))      the non-negative form (Lucene's)
 *
 * N is the number of lines, df the lines holding t, tf its count in the line, len the line's term
 * count. A term in more than maxDfShare·N lines scores 0: in a log, "error" on every line says
 * nothing about which line is wanted. Pure: terms are summed in the order given, so equal inputs give
 * equal floating-point outputs.
 */

export const BM25_K1 = 1.2;
export const BM25_B = 0.4;

export interface Bm25Options {
  k1?: number;
  b?: number;
  /** Terms in more than this share of lines score 0. 1 = no cutoff. */
  maxDfShare?: number;
  /** Also split snake_case, kebab-case and camelCase words into their parts. */
  splitIdentifiers?: boolean;
}

/**
 * The terms of a line, lowercased: letters and digits, underscores kept inside words. With
 * splitIdentifiers, `PAYMENTS_SERVICE_PORT` and `paymentsServicePort` also yield payments, service,
 * port; a plural of more than four letters is folded to its singular, as match.ts did.
 */
export function lineTerms(text: string, splitIdentifiers = false): string[] {
  const out: string[] = [];
  // split() is about twice as fast as matchAll here, and this runs on every line of a hook's output.
  for (const w of text.split(NON_WORD)) {
    if (!w) continue;
    const low = w.toLowerCase();
    // Only a word with an underscore or an inner capital has parts (the common case stays cheap).
    if (!splitIdentifiers || !(w.includes("_") || INNER_CAP.test(w))) {
      out.push(splitIdentifiers ? singular(low) : low);
      continue;
    }
    let n = 0;
    for (const p of w.replace(CAMEL, "$1_$2").toLowerCase().split("_"))
      if (p) {
        out.push(singular(p));
        n++;
      }
    if (n > 1) out.push(low);
  }
  return out;
}

const NON_WORD = /[^\p{L}\p{N}_]+/u;
const INNER_CAP = /[\p{Ll}\p{N}]\p{Lu}/u;
const CAMEL = /([\p{Ll}\p{N}])(\p{Lu})/gu;
/** A crude plural fold, so "users" in a prompt meets "user" in a line. */
const singular = (w: string) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

/** BM25 score of every line for `terms` (already normalised by the caller's own rules). */
export function bm25Lines(lines: string[], terms: string[], opts: Bm25Options = {}): Float64Array {
  const n = lines.length;
  const score = new Float64Array(n);
  if (!n || !terms.length) return score;
  const k1 = opts.k1 ?? BM25_K1;
  const b = opts.b ?? BM25_B;
  const rawMaxDf = (opts.maxDfShare ?? 1) * n;
  // For small outputs (N < 60), a strict 5% share cutoff drops terms present on just 2 lines;
  // relax up to 15% (at least 2 lines, strictly < n when maxDfShare < 1) so small-N hits survive.
  const maxDf =
    opts.maxDfShare !== undefined && opts.maxDfShare < 1 && n < 60 && opts.maxDfShare <= 0.15
      ? Math.max(1, Math.min(n - 1, Math.max(2, Math.floor(n * 0.15))))
      : Math.max(1, rawMaxDf);
  const want = new Set(terms);
  // One pass over the text: per line, its length and the counts of the wanted terms only.
  const len = new Float64Array(n);
  const tfs: Array<Map<string, number> | null> = new Array(n).fill(null);
  const df = new Map<string, number>();
  let total = 0;
  // Cheap test first: a line holding none of the wanted terms (as substrings) needs only its length.
  const probes = [...want];
  for (let i = 0; i < n; i++) {
    const line = lines[i]!;
    const low = line.toLowerCase();
    if (!probes.some((t) => low.includes(t))) {
      const c = countWords(line);
      len[i] = c;
      total += c;
      continue;
    }
    const ts = lineTerms(line, opts.splitIdentifiers);
    len[i] = ts.length;
    total += ts.length;
    let tf: Map<string, number> | null = null;
    for (const t of ts) {
      if (!want.has(t)) continue;
      tf ??= new Map();
      const c = tf.get(t) ?? 0;
      if (c === 0) df.set(t, (df.get(t) ?? 0) + 1);
      tf.set(t, c + 1);
    }
    tfs[i] = tf;
  }
  const avg = total / n || 1;
  const idf = new Map<string, number>();
  for (const t of want) {
    const d = df.get(t) ?? 0;
    if (d > 0 && d <= Math.max(1, maxDf)) idf.set(t, Math.log(1 + (n - d + 0.5) / (d + 0.5)));
  }
  if (!idf.size) return score;
  const queryLen = Math.max(1, want.size);
  for (let i = 0; i < n; i++) {
    const tf = tfs[i];
    if (!tf) continue;
    const lenRatio = Math.min(2.5, Math.max(0.5, len[i]! / avg));
    const norm = k1 * (1 - b + b * lenRatio);
    let s = 0;
    let matchedDistinct = 0;
    for (const t of want) {
      const w = idf.get(t);
      const f = tf.get(t);
      if (w !== undefined && f) {
        s += (w * f * (k1 + 1)) / (f + norm);
        matchedDistinct++;
      }
    }
    if (matchedDistinct > 0) {
      score[i] = s * (1 + 0.4 * (matchedDistinct / queryLen));
    }
  }
  return score;
}

/**
 * Words in a line, for length normalisation only. An identifier counts once; lineTerms counts its
 * parts too, so a line with no wanted term is slightly shorter here: a small bias in avglen only.
 */
function countWords(line: string): number {
  let c = 0;
  let inWord = false;
  for (let k = 0; k < line.length; k++) {
    const ch = line.charCodeAt(k);
    const w =
      (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch > 127;
    if (w && !inWord) c++;
    inWord = w;
  }
  return c;
}

/** Indexes of lines with a score above 0, best first, ties in reading order. */
export function rankedLines(score: ArrayLike<number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < score.length; i++) if (score[i]! > 0) out.push(i);
  return out.sort((a, b) => score[b]! - score[a]! || a - b);
}
