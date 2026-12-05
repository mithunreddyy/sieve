import { queryTerms } from "../search.ts";
import { byteLength } from "../text.ts";
import type { Extractor } from "./types.ts";
import { compact, lines, plural, share } from "./util.ts";

/** Collapse contiguous matching line numbers into ranges (e.g. `1-8, 10, 12-14`). */
function formatLineRanges(nums: number[]): string {
  if (!nums.length) return "";
  const out: string[] = [];
  let start = nums[0]!;
  let end = nums[0]!;
  for (let i = 1; i < nums.length; i++) {
    const n = nums[i]!;
    if (n === end) continue;
    if (n === end + 1) {
      end = n;
    } else {
      out.push(end > start ? `${start}-${end}` : `${start}`);
      start = n;
      end = n;
    }
  }
  out.push(end > start ? `${start}-${end}` : `${start}`);
  return out.join(", ");
}

const MATCH = /^(?!\s+at\s+)(.+?):(\d+)(?::(\d+))?[:-](.*)$/;
const DECL =
  /\b(function\*?|class|interface|type|enum|struct|trait|impl|def|fn|func|module|namespace|protocol|object|record)\s+([A-Za-z_$][\w$]*)|\b(const|let|var|val)\s+([A-Za-z_$][\w$]*)\s*[:=]\s*(async\s*)?(function|\(|[A-Za-z_$][\w$]*\s*=>)|^\s*([A-Za-z_$][\w$]*)\s*[:=]\s*(async\s+)?function\b/;

/** The searched symbol: from the tool's pattern, else the command's first non-flag argument. */
export function searchedName(command?: string, pattern?: string): string | null {
  const pick = (p: string) => {
    const m = /^[\\b^]*([A-Za-z_$][\w$]*)[\\b$]*$/.exec(p.replace(/^['"]|['"]$/g, ""));
    return m ? m[1]! : null;
  };
  if (pattern) return pick(pattern);
  if (!command) return null;
  const parts = command.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
  const i = parts.findIndex((p) => /^(rg|grep|egrep|ag|ack|git)$/.test(p.split("/").pop()!));
  if (i === -1) return null;
  for (const p of parts.slice(i + 1)) {
    if (p === "grep") continue;
    if (p.startsWith("-")) continue;
    return pick(p);
  }
  return null;
}

/**
 * grep / rg results: definitions of the searched name first, then every file with its
 * match count and line numbers, with the first match line (and lines matching the intent)
 * shown per file. Every file and line number stays listed.
 */
export const searchResults: Extractor = {
  id: "search",
  detect: ({ command, toolName, text }) => {
    const sh = share(lines(text), MATCH);
    if (sh < 0.6) return 0;
    return /\b(rg|grep|ag|ack|git grep)\b/.test(command ?? "") || toolName === "Grep" ? 95 : 70;
  },
  extract({ text, command, pattern, intent, budget }) {
    const name = searchedName(command, pattern);
    const terms = intent ? queryTerms(intent).filter((t) => t.length > 2) : [];
    const files = new Map<string, Array<{ line: number; text: string }>>();
    const other: string[] = [];
    for (const l of lines(text)) {
      const m = MATCH.exec(l);
      if (!m) {
        if (l.trim() && l !== "--") other.push(l);
        continue;
      }
      if (!files.has(m[1]!)) files.set(m[1]!, []);
      files.get(m[1]!)!.push({ line: Number(m[2]), text: m[4]! });
    }
    if (!files.size) return null;
    const total = [...files.values()].reduce((n, x) => n + x.length, 0);
    const defs: string[] = [];
    for (const [f, hits] of files) {
      for (const h of hits) {
        const d = DECL.exec(h.text);
        const declared = d ? (d[2] ?? d[4] ?? d[7]) : null;
        // Quoted verbatim, exactly as the tool printed it.
        if (declared && (!name || declared === name)) defs.push(`  ${f}:${h.line}:${h.text}`);
      }
    }
    const out = [
      `${plural(total, "match", "matches")} in ${plural(files.size, "file")}${name ? ` for ${name}` : ""}`,
    ];
    if (defs.length) {
      const defCap = Math.max(512, Math.floor(budget * 0.4));
      const keptDefs: string[] = [];
      let defBytes = 0;
      for (const d of defs.slice(0, 40)) {
        const b = byteLength(d) + 1;
        if (keptDefs.length > 0 && defBytes + b > defCap) break;
        keptDefs.push(d);
        defBytes += b;
      }
      out.push("", `definitions${name ? ` of ${name}` : ""}:`, ...keptDefs);
    }
    // With many files, the file and line-number listing is what fits; sample lines are dropped.
    const samples = files.size <= 120;
    const sampleCap = defs.length > 0 || budget <= 4096 ? 100 : 160;
    out.push("", `by file (matches: line numbers${samples ? "; first match shown" : ""}):`);

    // Precompute file header lines and sample line counts for cross-file sample deduplication.
    const entries: Array<{
      header: string;
      cands: Array<{ line: number; text: string }>;
    }> = [];
    const sampleCounts = new Map<string, number>();
    let remainingHeadersBytes = 0;
    for (const [f, hits] of files) {
      const header = `  ${f} (${hits.length}): ${formatLineRanges(hits.map((h) => h.line))}`;
      remainingHeadersBytes += byteLength(header) + 1;
      const cands: Array<{ line: number; text: string }> = [];
      if (samples) {
        const first = hits[0]!.text.trim().slice(0, sampleCap);
        if (first) cands.push({ line: hits[0]!.line, text: first });
        for (const h of hits.slice(1)) {
          const low = h.text.toLowerCase();
          if (terms.length && terms.every((t) => low.includes(t))) {
            const t = h.text.trim().slice(0, sampleCap);
            if (t) cands.push({ line: h.line, text: t });
          }
        }
        for (const c of cands) sampleCounts.set(c.text, (sampleCounts.get(c.text) ?? 0) + 1);
      }
      entries.push({ header, cands });
    }

    let usedBytes = byteLength(out.join("\n")) + 1;
    const otherBytes = other.length ? byteLength(other.join("\n")) + 2 : 0;
    const sampleCeiling = Math.max(0, budget * 0.92 - otherBytes);
    const emittedDupSamples = new Set<string>();
    let shown = 0;
    for (const { header, cands } of entries) {
      out.push(header);
      const hb = byteLength(header) + 1;
      usedBytes += hb;
      remainingHeadersBytes -= hb;
      for (const c of cands) {
        const count = sampleCounts.get(c.text) ?? 1;
        if (count > 1) {
          if (emittedDupSamples.has(c.text)) continue;
        }
        const sampleLine = count > 1 ? `      ${count}× ${c.text}` : `      ${c.line}: ${c.text}`;
        const sb = byteLength(sampleLine) + 1;
        if (usedBytes + sb + remainingHeadersBytes > sampleCeiling) continue;
        if (count > 1) emittedDupSamples.add(c.text);
        out.push(sampleLine);
        usedBytes += sb;
        shown += Math.max(count, 1);
      }
    }
    if (other.length) out.push("", ...other);
    const unshown = Math.max(0, total - shown);
    return {
      extractor: "search",
      body: out.join("\n"),
      dropped: compact([
        unshown > 0 && `the text of ${plural(unshown, "match line")} (file and line numbers kept)`,
      ]),
      keptVerbatim: false,
    };
  },
};
