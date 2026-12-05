/**
 * Cross-call block dedup (ADR 0027). An output that repeats a block of lines this reader was already
 * shown whole, in this session and compaction epoch, gets that block replaced by a pointer to where
 * it was shown. The index is per reader (session + agent context + epoch) and lives in memory only.
 *
 * Lines are hashed to 53 bits; a block is found through windows of WINDOW consecutive line hashes,
 * confirmed line by line against the source's hashes, and extended while the lines keep matching.
 * Everything is linear in the number of lines. Memory is bounded: at most MAX_WINDOWS entries per
 * reader (a number → number map, about 40 bytes each; the oldest source is evicted when full), and
 * the daemon keeps at most 32 readers.
 *
 * Error lines are never inside a run (invariant 4): a run stops before one, so it stays in the output.
 */
import { isErrorLine } from "./errors.ts";
import { byteLength, formatInt } from "./text.ts";

export const WINDOW = 8;
export const MIN_RUN_BYTES = 400;
export const MAX_WINDOWS = 20_000;
/** A window's source and line, packed in one number: src * LINE_SPAN + line. */
const LINE_SPAN = 2 ** 21;

export interface Run {
  /** 1-based, inclusive lines of the new output. */
  from: number;
  to: number;
  srcId: string;
  /** 1-based first line of the same block in the source. */
  srcFrom: number;
}

const MASK53 = (1n << 53n) - 1n;
const lineHash = (s: string) => Number(BigInt(Bun.hash(s)) & MASK53);

function hashes(lines: string[]): Float64Array {
  const h = new Float64Array(lines.length);
  for (let i = 0; i < lines.length; i++) h[i] = lineHash(lines[i]!);
  return h;
}

/** A 32-bit key for the window starting at i. Collisions only cost a failed confirmation. */
function windowKey(h: Float64Array, i: number): number {
  let k = 0x811c9dc5;
  for (let j = 0; j < WINDOW; j++) k = Math.imul(k ^ (h[i + j]! % 0x100000000), 0x01000193) >>> 0;
  return k;
}

const BLANK = lineHash("");
function blankWindow(lines: string[], h: Float64Array, i: number): boolean {
  for (let j = 0; j < WINDOW; j++) if (h[i + j] !== BLANK && lines[i + j]!.trim() !== "") return false;
  return true;
}

interface SourceEntry {
  id: string;
  h: Float64Array;
  keys: number[];
  hits: number;
  lastUsed: number;
}

export class BlockIndex {
  private readonly windows = new Map<number, number>();
  /** Sources by slot number; an evicted source leaves an empty slot, so packed slots stay valid. */
  private readonly sources: Array<SourceEntry | undefined> = [];
  private tick = 0;

  constructor(private readonly maxWindows = MAX_WINDOWS) {}

  /** Index an output the reader received whole. When full, LFU-LRU evicts the coldest source. */
  add(id: string, lines: string[]): void {
    if (lines.length < WINDOW || this.sources.some((s) => s?.id === id)) return;
    const h = hashes(lines);
    const keys: number[] = [];
    const src = this.sources.push({ id, h, keys, hits: 0, lastUsed: ++this.tick }) - 1;
    const last = Math.min(lines.length, LINE_SPAN) - WINDOW;
    for (let i = 0; i <= last; i++) {
      if (blankWindow(lines, h, i)) continue;
      const k = windowKey(h, i);
      if (this.windows.has(k)) continue;
      while (this.windows.size >= this.maxWindows && this.evict(src)) {}
      if (this.windows.size >= this.maxWindows) break;
      this.windows.set(k, src * LINE_SPAN + i);
      keys.push(k);
    }
  }

  private evict(protectedSrc: number): boolean {
    let victim = -1;
    let bestHits = Infinity;
    let bestUsed = Infinity;
    for (let idx = 0; idx < this.sources.length; idx++) {
      if (idx === protectedSrc) continue;
      const s = this.sources[idx];
      if (!s) continue;
      if (s.hits < bestHits || (s.hits === bestHits && s.lastUsed < bestUsed)) {
        victim = idx;
        bestHits = s.hits;
        bestUsed = s.lastUsed;
      }
    }
    if (victim < 0) return false;
    const s = this.sources[victim]!;
    for (const k of s.keys) {
      const cur = this.windows.get(k);
      if (cur !== undefined && Math.floor(cur / LINE_SPAN) === victim) this.windows.delete(k);
    }
    this.sources[victim] = undefined;
    return true;
  }

  /** Blocks of `lines` already indexed: at least WINDOW lines and MIN_RUN_BYTES, never overlapping. */
  find(lines: string[]): Run[] {
    const runs: Run[] = [];
    if (lines.length < WINDOW || !this.windows.size) return runs;
    const h = hashes(lines);
    const err = lines.map((l) => isErrorLine(l));
    let i = 0;
    while (i + WINDOW <= lines.length) {
      if (blankWindow(lines, h, i)) {
        i++;
        continue;
      }
      const packedExact = this.windows.get(windowKey(h, i));
      const srcExact =
        packedExact === undefined ? undefined : this.sources[Math.floor(packedExact / LINE_SPAN)];
      if (packedExact !== undefined && srcExact) {
        const lineOff = packedExact % LINE_SPAN;
        const s = srcExact.h;
        let len = 0;
        while (
          i + len < lines.length &&
          lineOff + len < s.length &&
          h[i + len] === s[lineOff + len] &&
          !err[i + len]
        )
          len++;
        if (len >= WINDOW) {
          let bytes = 0;
          for (let j = i; j < i + len; j++) bytes += byteLength(lines[j]!) + 1;
          if (bytes >= MIN_RUN_BYTES) {
            srcExact.hits++;
            srcExact.lastUsed = ++this.tick;
            runs.push({ from: i + 1, to: i + len, srcId: srcExact.id, srcFrom: lineOff + 1 });
            i += len;
            continue;
          }
        }
      }
      i++;
    }
    return runs;
  }
}

/** The output with each run replaced by one line saying where the reader already saw it. */
export function dedupRender(lines: string[], runs: Run[], id: string): string {
  const out: string[] = [];
  let next = 1;
  for (const r of runs) {
    for (let n = next; n < r.from; n++) out.push(lines[n - 1]!);
    const srcTo = r.srcFrom + (r.to - r.from);
    out.push(
      `[lines ${r.from}–${r.to} (${formatInt(r.to - r.from + 1)} lines): identical to lines ${r.srcFrom}–${srcTo} of ${r.srcId}, shown to you earlier in this session; sieve_get {"id":"${r.srcId}","lines":"${r.srcFrom}-${srcTo}"}]`,
    );
    next = r.to + 1;
  }
  for (let n = next; n <= lines.length; n++) out.push(lines[n - 1]!);
  out.push(`[sieve ${id}] repeated blocks shortened; whole output: sieve_get {"id":"${id}"}`);
  return out.join("\n");
}
