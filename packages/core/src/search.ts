import type { Database } from "bun:sqlite";
import type { Reranker } from "./embed.ts";
import { bm25Lines } from "./rank.ts";

export interface SearchQuery {
  query: string;
  scope?: "session" | "worktree" | "project";
  sort?: "relevance" | "timeline";
  cursor?: string;
  sessionId?: string | null;
  worktree?: string;
  /** Restrict to these archived items (sieve_batch). */
  archiveIds?: string[];
  /** Replace words with zero matches by the closest indexed word (default true). */
  spellfix?: boolean;
  /** Reorders the lexical candidates by closeness to the whole query; fused with the lexical order. */
  rerank?: Reranker;
  now?: number;
  /** BM25F weight of the title (command, path) against the body; default TITLE_WEIGHT (ADR 0032). */
  titleWeight?: number;
  /** Reciprocal rank fusion constant; default RRF_K (ADR 0032). */
  rrfK?: number;
}

export interface SearchHit {
  archiveId: string;
  chunk: number;
  title: string;
  source: string;
  snippet: string;
  startLine: number;
  endLine: number;
  seenAt: number;
  stale: boolean;
  score: number;
}

export interface SearchPage {
  hits: SearchHit[];
  total: number;
  nextCursor: string | null;
  /** Words that had no match and were replaced by a close indexed word. */
  corrections: Array<{ from: string; to: string }>;
}

export const PAGE_SIZE = 5;
const CANDIDATES = 50;
export const RRF_K = 60;
/**
 * BM25F weight of a chunk's title (command, heading path) against its body. Measured at 5 in ADR 0032:
 * better only on queries that name their tool, equal without them, so it stays 1.
 */
export const TITLE_WEIGHT = 1;
const HALF_LIFE_DAYS = 14;
const SESSION_BOOST = 1.25;
const SNIPPET_BYTES = 800;
const CODE_SNIPPET_BYTES = 2048;

export function queryTerms(q: string): string[] {
  const seen = new Set<string>();
  for (const m of q.toLowerCase().matchAll(/[\p{L}\p{N}_]+/gu)) seen.add(m[0]);
  return [...seen];
}

const quote = (t: string) => `"${t.replaceAll('"', '""')}"`;

/** FTS5's BM25, with per-column weights (title, body) when the title weight is not 1. */
const bm25Order = (table: string, titleWeight: number) =>
  titleWeight === 1 ? `bm25(${table})` : `bm25(${table}, ${Number(titleWeight)}, 1.0)`;

function ranked(
  db: Database,
  table: "chunks_fts" | "chunks_tri",
  match: string,
  titleWeight: number,
  archiveIds?: string[],
): number[] {
  if (!match) return [];
  // bm25(t, wTitle, wBody): FTS5's per-column weights, i.e. BM25F field weighting.
  const order = bm25Order(table, titleWeight);
  // A restriction to some archives goes into the candidate query: filtered afterwards, the top
  // candidates of a large project could all come from other archives and the search found nothing.
  const only = archiveIds
    ? ` AND rowid IN (SELECT id FROM chunks WHERE archive_id IN (${archiveIds.map(() => "?").join(",")}))`
    : "";
  try {
    return (
      db
        .query(
          `SELECT rowid FROM ${table} WHERE ${table} MATCH ?${only} ORDER BY ${order} LIMIT ${CANDIDATES}`,
        )
        .all(match, ...(archiveIds ?? [])) as { rowid: number }[]
    ).map((r) => r.rowid);
  } catch {
    return [];
  }
}

/**
 * Hybrid search: FTS5 porter (words) and trigram (partial names) lists fused by reciprocal
 * rank (k=60), then boosted by recency (14-day half-life) and by the current session.
 */
export function search(db: Database, q: SearchQuery): SearchPage {
  const corrections: SearchPage["corrections"] = [];
  const empty = (): SearchPage => ({ hits: [], total: 0, nextCursor: null, corrections });
  let terms = queryTerms(q.query);
  if (terms.length === 0) return empty();
  if (q.spellfix !== false) {
    terms = terms.map((t) => {
      if (hasMatch(db, t)) return t;
      const fix = suggest(db, t);
      if (fix) corrections.push({ from: t, to: fix });
      return fix ?? t;
    });
  }
  const now = q.now ?? Date.now();
  const tw = q.titleWeight ?? TITLE_WEIGHT;
  const k = q.rrfK ?? RRF_K;
  const words = ranked(db, "chunks_fts", terms.map(quote).join(" OR "), tw, q.archiveIds);
  const grams = ranked(
    db,
    "chunks_tri",
    terms
      .filter((t) => t.length >= 3)
      .map(quote)
      .join(" OR "),
    tw,
    q.archiveIds,
  );
  const rrf = new Map<number, number>();
  for (const list of [words, grams]) {
    list.forEach((id, rank) => {
      rrf.set(id, (rrf.get(id) ?? 0) + 1 / (k + rank + 1));
    });
  }
  if (rrf.size === 0) return empty();

  const ids = [...rrf.keys()];
  const params: (string | number)[] = [q.sessionId ?? "", ...ids];
  let scopeSql = "";
  const scope = q.scope ?? "project";
  if (scope === "session") {
    if (!q.sessionId) return empty();
    scopeSql = "AND s.session_id = ?";
    params.push(q.sessionId);
  } else if (scope === "worktree" && q.worktree) {
    scopeSql = "AND s.worktree = ?";
    params.push(q.worktree);
  }
  let idSql = "";
  if (q.archiveIds) {
    if (!q.archiveIds.length) return empty();
    idSql = `AND c.archive_id IN (${q.archiveIds.map(() => "?").join(",")})`;
    params.push(...q.archiveIds);
  }
  const rows = db
    .query(
      `SELECT c.id, c.archive_id AS archiveId, c.seq, c.title, c.body, c.is_code AS isCode,
         c.start_line AS startLine, c.end_line AS endLine,
         MAX(s.created_at) AS seenAt,
         MAX(CASE WHEN s.session_id = ? THEN 1 ELSE 0 END) AS inSession,
         (SELECT source FROM sightings x WHERE x.archive_id = c.archive_id ORDER BY x.id DESC LIMIT 1) AS source,
         (SELECT source_kind || char(0) || worktree FROM sightings x WHERE x.archive_id = c.archive_id
            ORDER BY x.id DESC LIMIT 1) AS origin
       FROM chunks c JOIN sightings s ON s.archive_id = c.archive_id
       WHERE c.id IN (${ids.map(() => "?").join(",")}) ${scopeSql} ${idSql}
       GROUP BY c.id`,
    )
    .all(...params) as Array<{
    id: number;
    archiveId: string;
    seq: number;
    title: string;
    body: string;
    isCode: number;
    startLine: number;
    endLine: number;
    seenAt: number;
    inSession: number;
    source: string;
    origin: string;
  }>;

  // A reranker orders the same candidates by similarity; its order joins the lexical lists in the fusion.
  if (q.rerank && rows.length > 1) {
    const sims = q.rerank(
      q.query,
      rows.map((r) => ({ id: r.id, text: `${r.title}\n${r.body}` })),
    );
    [...rows]
      .filter((r) => sims.has(r.id))
      .sort((a, b) => (sims.get(b.id) ?? 0) - (sims.get(a.id) ?? 0) || a.id - b.id)
      .forEach((r, rank) => {
        rrf.set(r.id, (rrf.get(r.id) ?? 0) + 1 / (k + rank + 1));
      });
  }

  const hits: Array<SearchHit & { rowid: number }> = rows.map((r) => {
    const ageDays = Math.max(0, now - r.seenAt) / 86_400_000;
    const score =
      (rrf.get(r.id) ?? 0) * (1 + 2 ** (-ageDays / HALF_LIFE_DAYS)) * (r.inSession ? SESSION_BOOST : 1);
    return {
      rowid: r.id,
      archiveId: r.archiveId,
      chunk: r.seq,
      title: r.title,
      source: r.source,
      snippet: snippet(r.body, terms, r.isCode === 1),
      startLine: r.startLine,
      endLine: r.endLine,
      seenAt: r.seenAt,
      stale: isStale(db, r.archiveId, r.source, r.origin),
      score,
    };
  });
  if (q.sort === "timeline") hits.sort((a, b) => a.seenAt - b.seenAt || a.rowid - b.rowid);
  else hits.sort((a, b) => b.score - a.score || a.rowid - b.rowid);

  const offset = parseCursor(q.cursor);
  const page = hits.slice(offset, offset + PAGE_SIZE).map(({ rowid: _r, ...h }) => h);
  const next = offset + PAGE_SIZE < hits.length ? String(offset + PAGE_SIZE) : null;
  return { hits: page, total: hits.length, nextCursor: next, corrections };
}

/**
 * A hit from a file (read or indexed) is stale when the watcher's current content id for that
 * path differs from the archived one. Unknown files are not flagged.
 */
export function isStale(db: Database, archiveId: string, path: string, origin: string): boolean {
  const [kind, worktree] = origin.split("\u0000");
  if (kind !== "read" && kind !== "index") return false;
  try {
    const f = db
      .query("SELECT content_id FROM files WHERE worktree = ? AND path = ?")
      .get(worktree ?? "", path) as {
      content_id: string;
    } | null;
    return !!f && f.content_id !== archiveId;
  } catch {
    return false;
  }
}

function hasMatch(db: Database, term: string): boolean {
  const q = (table: string) => {
    try {
      return !!db.query(`SELECT 1 FROM ${table} WHERE ${table} MATCH ? LIMIT 1`).get(quote(term));
    } catch {
      return false;
    }
  };
  return q("chunks_fts") || (term.length >= 3 && q("chunks_tri"));
}

/** Damerau-Levenshtein (optimal string alignment) distance, stopping early above `max`. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev2: number[] = new Array(b.length + 1).fill(0);
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        v = Math.min(v, prev2[j - 2]! + 1);
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    prev2.splice(0, prev2.length, ...prev);
    prev = cur;
    if (rowMin > max) return max + 1;
  }
  return prev[b.length]!;
}

/**
 * The closest indexed word to a word with no matches: same first letter, within 1 edit for
 * words of up to 5 letters and 2 edits otherwise; ties go to the word in more chunks.
 * Compound underscore/hyphen words are split and corrected per part cleanly.
 */
export function suggest(db: Database, term: string): string | null {
  if (/[_-]/.test(term)) {
    const parts = term.split(/([_-])/);
    let changed = false;
    const fixed = parts.map((p) => {
      if (p === "_" || p === "-" || !p) return p;
      if (hasMatch(db, p)) return p;
      const fix = suggestSingle(db, p);
      if (fix) {
        changed = true;
        return fix;
      }
      return p;
    });
    return changed ? fixed.join("") : null;
  }
  return suggestSingle(db, term);
}

function suggestSingle(db: Database, term: string): string | null {
  if (term.length < 4 || /\d/.test(term)) return null;
  const max = term.length <= 5 ? 1 : 2;
  const first = term[0]!;
  let rows: Array<{ term: string; doc: number }>;
  try {
    rows = db
      .query(
        "SELECT term, doc FROM chunks_vocab WHERE term >= ? AND term < ? AND length(term) BETWEEN ? AND ?",
      )
      .all(
        first,
        String.fromCodePoint(first.codePointAt(0)! + 1),
        term.length - max,
        term.length + max,
      ) as typeof rows;
  } catch {
    return null;
  }
  let best: { term: string; d: number; doc: number } | null = null;
  for (const r of rows) {
    if (r.term === term) continue;
    const d = editDistance(term, r.term, max);
    if (d > max) continue;
    if (
      !best ||
      d < best.d ||
      (d === best.d && (r.doc > best.doc || (r.doc === best.doc && r.term < best.term)))
    )
      best = { term: r.term, d, doc: r.doc };
  }
  return best?.term ?? null;
}

function parseCursor(c?: string): number {
  if (!c) return 0;
  const n = Number.parseInt(c, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** Pick the highest-BM25-density contiguous window within `limit` bytes, padded with context. */
export function snippet(body: string, terms: string[], isCode: boolean): string {
  const limit = isCode ? CODE_SNIPPET_BYTES : SNIPPET_BYTES;
  if (Buffer.byteLength(body) <= limit) return body;
  const lines = body.split("\n");
  const n = lines.length;
  const scores = Array.from(bm25Lines(lines, terms, { splitIdentifiers: true }));
  let hasPositive = scores.some((s) => s > 0);
  if (!hasPositive && terms.length) {
    for (let i = 0; i < n; i++) {
      const low = lines[i]!.toLowerCase();
      let s = 0;
      for (const t of terms) if (low.includes(t)) s++;
      scores[i] = s;
      if (s > 0) hasPositive = true;
    }
  }

  let coreL = 0;
  let coreR = 0;
  if (hasPositive) {
    const lineBytes = lines.map((l) => Buffer.byteLength(l));
    let bestScore = -1;
    let bestBytes = Infinity;
    let l = 0;
    let winScore = 0;
    let winBytes = 0;
    for (let r = 0; r < n; r++) {
      winScore += scores[r]!;
      winBytes += lineBytes[r]! + (r > l ? 1 : 0);
      while (l < r && winBytes > limit) {
        winScore -= scores[l]!;
        winBytes -= lineBytes[l]! + 1;
        l++;
      }
      if (winBytes <= limit && (winScore > bestScore || (winScore === bestScore && winBytes < bestBytes))) {
        bestScore = winScore;
        bestBytes = winBytes;
        coreL = l;
        coreR = r;
      }
    }
    if (bestScore <= 0) {
      let bestIdx = 0;
      for (let i = 1; i < n; i++) if (scores[i]! > scores[bestIdx]!) bestIdx = i;
      coreL = bestIdx;
      coreR = bestIdx;
    } else {
      while (coreL < coreR && scores[coreL]! <= 0) coreL++;
      while (coreR > coreL && scores[coreR]! <= 0) coreR--;
    }
  }

  const pick = new Set<number>();
  let used = 0;
  for (let i = coreL; i <= coreR; i++) {
    const b = Buffer.byteLength(lines[i]!) + (pick.size > 0 ? 1 : 0);
    if (pick.size > 0 && used + b > limit) break;
    pick.add(i);
    used += b;
  }
  let lo = coreL - 1;
  let hi = coreR + 1;
  while (lo >= 0 || hi < n) {
    let grew = false;
    for (const i of [hi, lo]) {
      if (i < 0 || i >= n) continue;
      const b = Buffer.byteLength(lines[i]!) + 1;
      if (used + b > limit) continue;
      pick.add(i);
      used += b;
      grew = true;
    }
    hi++;
    lo--;
    if (!grew && (lo < 0 || hi >= n)) break;
    if (!grew && used > limit - 40) break;
  }
  const idx = [...pick].sort((a, b) => a - b);
  let out = idx.map((i) => lines[i]!).join("\n");
  if (Buffer.byteLength(out) > limit)
    out = Buffer.from(out).subarray(0, limit).toString("utf8").replace(/�$/, "");
  return out;
}
