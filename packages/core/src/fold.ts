import { ERROR_LINE, isErrorLine } from "./errors.ts";
import { type Extraction, runExtractors } from "./extract/index.ts";
import { intentTerms } from "./intent.ts";
import { queryTerms } from "./search.ts";
import type { ArchivedItem } from "./store.ts";
import { byteLength, cleanTerminal, formatInt } from "./text.ts";
import { countTokens } from "./tokens.ts";

export const THRESHOLDS = {
  /** Output smaller than this passes through untouched. */
  passBelow: 1024,
  /** Agents that can replace results get a receipt above this. */
  replaceAbove: 4096,
  /** A fold is kept only if it saves at least this many characters... */
  minSaveChars: 768,
  /** ...and at least this fraction of the original. */
  minSaveRatio: 0.1,
} as const;

export interface FallbackBudget {
  head: number;
  tail: number;
  intent: number;
  /** Bytes for error and failure lines lifted out of the dropped middle. */
  errors: number;
}

/** Hook replies: first 6 KB plus last 2 KB. */
export const HOOK_BUDGET: FallbackBudget = { head: 6144, tail: 2048, intent: 1536, errors: 3072 };
/**
 * A result the agent shows the model only a 2 KB preview of (Claude Code, for a result it keeps in a
 * file): the whole receipt has to fit in that window, errors included, or they are cut off.
 */
export const PREVIEW_WINDOW = 2000;
const kb = (n: number) => Math.round(n / 1024);

/** What goes under the receipt header when the agent shows the model only a 2 KB preview of it. Pure. */
export function previewNote(id: string, receivedBytes: number, partialOf?: number): string {
  const read = `Read any part exactly: sieve_get {"id":"${id}","lines":"a-b"}.`;
  return partialOf === undefined
    ? `Claude Code shows you only the first 2 KB of a result this large. ${read}`
    : `Claude Code shows you only the first 2 KB of a result this large, and passed on just the first ${kb(receivedBytes)} KB of ${kb(partialOf)} KB to Sieve. ${read}`;
}

/** Bash output larger than this reaches a Claude Code hook as a prefix, and the model as a 2 KB preview (measured live). */
export const CLAUDE_CODE_CUT_BYTES = 30_000;

export const PREVIEW_BUDGET: FallbackBudget = { head: 448, tail: 224, intent: 192, errors: 576 };
export const PREVIEW_EXTRACT_BUDGET = 768;
/** sieve_run previews: at most 4 KB in total. */
export const RUN_PREVIEW_BUDGET: FallbackBudget = { head: 1536, tail: 1024, intent: 512, errors: 768 };

export interface FoldPlan {
  extractor: string;
  head: string;
  tail: string;
  /** 1-based inclusive range of dropped lines */
  omitted: { from: number; to: number };
  intentLines: string[];
  /** Error/failure lines (with two lines of context) from the dropped middle. */
  errorLines: string[];
}

export { ERROR_LINE };

const numbered = (i: number, l: string) =>
  `${String(i + 1).padStart(6)}│ ${l.length > 300 ? `${l.slice(0, 300)}…` : l}`;

/** Fallback extractor: whole lines from the start and end, plus middle lines matching intent. */
export function fallbackPlan(text: string, budget: FallbackBudget, intent?: string): FoldPlan | null {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  let h = 0;
  let used = 0;
  while (h < lines.length && used + byteLength(lines[h]!) + 1 <= budget.head)
    used += byteLength(lines[h++]!) + 1;
  let t = lines.length;
  used = 0;
  while (t > h && used + byteLength(lines[t - 1]!) + 1 <= budget.tail) used += byteLength(lines[--t]!) + 1;
  if (t <= h) return null;
  const intentLines: string[] = [];
  const terms = intentTerms(intent, true);
  if (terms.length) {
    // Keep only the best-matching lines, so "row 2500" does not pull in every line that
    // contains "row" or "22500". Whole-word hits count double, the exact phrase most.
    const phrase = (intent ?? "").toLowerCase().trim();
    let best = 0;
    const scored: Array<{ i: number; score: number }> = [];
    for (let i = h; i < t; i++) {
      const low = lines[i]!.toLowerCase();
      let score = 0;
      let words: Set<string> | null = null;
      for (const x of terms) {
        if (!low.includes(x)) continue;
        words ??= new Set(queryTerms(low));
        score += words.has(x) ? 2 : 1;
      }
      if (score > 0 && terms.length > 1 && low.includes(phrase)) score += 2 * terms.length;
      if (score === 0) continue;
      scored.push({ i, score });
      if (score > best) best = score;
    }
    scored.sort((a, b) => b.score - a.score || a.i - b.i);
    let ib = 0;
    const pickedIntent: number[] = [];
    const minScore = best * 0.65;
    for (const { i, score } of scored) {
      if (score < minScore || pickedIntent.length >= 20) continue;
      const shown = numbered(i, lines[i]!);
      const b = byteLength(shown) + 1;
      if (ib + b > budget.intent) continue;
      pickedIntent.push(i);
      ib += b;
    }
    pickedIntent.sort((a, b) => a - b);
    for (const i of pickedIntent) intentLines.push(numbered(i, lines[i]!));
  }
  const errorLines: string[] = [];
  const errIndices: number[] = [];
  const errFreq = new Map<string, number>();
  const normErr = (l: string) => l.trim().replace(/\d+/g, "<n>");
  for (let i = h; i < t; i++) {
    if (!isErrorLine(lines[i]!)) continue;
    errIndices.push(i);
    const key = normErr(lines[i]!);
    errFreq.set(key, (errFreq.get(key) ?? 0) + 1);
  }
  if (errIndices.length) {
    // Prioritize unique/rare errors first, and later occurrences over repeated early boilerplate.
    const rankedErr = [...errIndices].sort(
      (a, b) => (errFreq.get(normErr(lines[a]!)) ?? 0) - (errFreq.get(normErr(lines[b]!)) ?? 0) || b - a,
    );
    const taken = new Set<number>();
    let eb = 0;
    for (const i of rankedErr) {
      if (eb >= budget.errors) break;
      for (let k = i; k < Math.min(i + 3, t); k++) {
        if (taken.has(k)) continue;
        const shown = numbered(k, lines[k]!);
        const b = byteLength(shown) + 1;
        if (eb + b > budget.errors) break;
        taken.add(k);
        eb += b;
      }
    }
    for (const k of [...taken].sort((a, b) => a - b)) errorLines.push(numbered(k, lines[k]!));
  }
  return {
    extractor: "fallback",
    // If even the first line is over budget, show a byte prefix of it (it is still listed as omitted).
    head: h > 0 ? lines.slice(0, h).join("\n") : truncateBytes(lines[0] ?? "", budget.head),
    tail: lines.slice(t).join("\n"),
    omitted: { from: h + 1, to: t },
    intentLines,
    errorLines,
  };
}

function truncateBytes(s: string, n: number): string {
  return Buffer.from(s).subarray(0, n).toString("utf8").replace(/�$/, "");
}

/** "Full output archived (n KB)." — or, when the agent passed on only a prefix, what was archived of what. */
const archivedLabel = (bytes: number, partialOf?: number) =>
  partialOf !== undefined && partialOf > bytes
    ? `Archived: the first ${Math.round(bytes / 1024)} KB of ${Math.round(partialOf / 1024)} KB (the agent passed on no more).`
    : `Full output archived (${Math.round(bytes / 1024)} KB).`;

/**
 * Render a receipt. A pure function of its inputs: no clock, no session, no counters, so
 * the same output always produces the same bytes (ADR 0003).
 */
export function renderReceipt(
  item: ArchivedItem,
  plan: FoldPlan,
  originalBytes: number,
  note?: string,
  preface?: string,
  partialOf?: number,
): string {
  const { from, to } = plan.omitted;
  const n = to - from + 1;
  const parts = [
    `[sieve ${item.id}] ${formatInt(item.tokens)} tokens (${item.tokenizer}), ${formatInt(item.lines)} lines`,
    `extractor: ${plan.extractor} · dropped: lines ${formatInt(from)}–${formatInt(to)} (${formatInt(n)} lines)${note ? ` · ${note}` : ""}`,
    ...(preface ? [preface] : []),
    "───",
    plan.head,
  ];
  parts.push(`… ${formatInt(n)} lines omitted …`);
  if (plan.errorLines.length) parts.push("errors and failures among them:", ...plan.errorLines);
  if (plan.intentLines.length) parts.push("lines among them matching your intent:", ...plan.intentLines);
  if (plan.errorLines.length || plan.intentLines.length) parts.push("…");
  if (plan.tail) parts.push(plan.tail);
  parts.push(
    "───",
    `${archivedLabel(originalBytes, partialOf)} Expand: sieve_get {"id":"${item.id}","lines":"${from}-${to}"}`,
    "Do not re-run the command to see more.",
  );
  return parts.join("\n");
}

/** Receipt for a format-aware extraction. Same purity rules as renderReceipt. */
export function renderExtraction(
  item: ArchivedItem,
  ex: Extraction,
  originalBytes: number,
  preface?: string,
  partialOf?: number,
): string {
  return [
    `[sieve ${item.id}] ${formatInt(item.tokens)} tokens (${item.tokenizer}), ${formatInt(item.lines)} lines`,
    `extractor: ${ex.extractor}${ex.dropped.length ? ` · dropped: ${ex.dropped.join(", ")}` : ""}`,
    ...(preface ? [preface] : []),
    "───",
    ex.body,
    "───",
    `${archivedLabel(originalBytes, partialOf)} Expand: sieve_get {"id":"${item.id}"}, or a range: {"id":"${item.id}","lines":"a-b"}`,
    "Do not re-run the command to see more.",
  ].join("\n");
}

/** Extractor bodies on the hook path aim for this size (failures may go to 3×). */
export const HOOK_EXTRACT_BUDGET = 16 * 1024;

export interface FoldInput {
  text: string;
  isError: boolean;
  intent?: string;
  command?: string;
  toolName?: string;
  pattern?: string;
  /** A line to put under the receipt header, e.g. a comparison with the previous run. */
  preface?: string;
  /** The agent shows only a short preview of the reply: keep the receipt inside it (PREVIEW_WINDOW). */
  compact?: boolean;
  /** Total size of the output when only a prefix of it could be archived. */
  partialOf?: number;
  /** Override THRESHOLDS.replaceAbove for tiered history compaction of older medium results. */
  minReplaceBytes?: number;
  /** Optional context pressure in [0, 1] to tighten fold thresholds and budgets smoothly. */
  pressure?: number;
  /** Optional per-extractor budget multipliers from `[extract.budget_scales]`. */
  budgetScales?: Readonly<Record<string, number>>;
}

function clampScales(scales: Readonly<Record<string, number>>, compact?: boolean): Record<string, number> {
  const out: Record<string, number> = {};
  const maxScale = compact ? 1.5 : 3;
  for (const [k, v] of Object.entries(scales)) {
    if (Number.isFinite(v)) out[k] = Math.min(maxScale, Math.max(0.5, v));
  }
  return out;
}

function scaleFallbackBudget(b: FallbackBudget, scale?: number): FallbackBudget {
  if (scale === undefined || !Number.isFinite(scale) || scale === 1) return b;
  const s = Math.min(3, Math.max(0.5, scale));
  return {
    head: Math.round(b.head * s),
    tail: Math.round(b.tail * s),
    intent: Math.round(b.intent * s),
    errors: Math.round(b.errors * s),
  };
}

export type FoldDecision = { kind: "pass" } | { kind: "replace"; text: string; extractor: string };

/** Does replacing an output of this length with one of newLen save enough to be worth it? */
export function worthIt(originalLen: number, newLen: number): boolean {
  const saved = originalLen - newLen;
  return saved >= THRESHOLDS.minSaveChars && saved >= originalLen * THRESHOLDS.minSaveRatio;
}

/**
 * Decide what the agent sees for one tool output (hook path). `item` is the archived
 * original; the caller archives before calling (nothing is lost).
 * - under 1 KB: pass
 * - errors: never cut, only cleaned of terminal codes
 * - over 4 KB: a format-aware extractor if one recognises the output, else the fallback
 *   (head, tail, error lines, intent lines); kept only if the saving clears both thresholds
 */
export function decideFold(input: FoldInput, item: ArchivedItem | null): FoldDecision {
  const { text } = input;
  if (text.length < THRESHOLDS.passBelow || !item) return { kind: "pass" };
  const cleaned = cleanTerminal(text);
  const cleanedOnly = (): FoldDecision =>
    worthIt(text.length, cleaned.length + 80)
      ? {
          kind: "replace",
          extractor: "clean",
          text: `${cleaned}\n[sieve ${item.id}] terminal codes removed; original: sieve_get {"id":"${item.id}"}`,
        }
      : { kind: "pass" };
  const p =
    input.pressure !== undefined && Number.isFinite(input.pressure)
      ? Math.min(1, Math.max(0, input.pressure))
      : 0;
  const replaceAbove = input.minReplaceBytes ?? Math.round(THRESHOLDS.replaceAbove * (1 - 0.6 * p));
  if (byteLength(cleaned) <= replaceAbove) return cleanedOnly();
  const scales = input.budgetScales ? clampScales(input.budgetScales, input.compact) : undefined;
  const hookExtractBudget = Math.round(HOOK_EXTRACT_BUDGET * (1 - 0.55 * p));
  const compactOverhead = input.compact
    ? byteLength(
        renderExtraction(
          item,
          {
            extractor: "placeholder",
            body: "",
            dropped: ["100 lines past the 1 KB budget"],
            keptVerbatim: false,
          },
          byteLength(text),
          input.preface,
          input.partialOf,
        ),
      )
    : 0;
  const maxBodyBytes = input.compact
    ? Math.max(384, Math.min(1280, PREVIEW_WINDOW - compactOverhead - 24))
    : undefined;
  const ex = runExtractors({
    text: cleaned,
    isError: input.isError,
    budget: input.compact ? PREVIEW_EXTRACT_BUDGET : hookExtractBudget,
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(p > 0 ? { pressure: p } : {}),
    ...(scales ? { budgetScales: scales } : {}),
    ...(input.intent ? { intent: input.intent } : {}),
    ...(input.command ? { command: input.command } : {}),
    ...(input.toolName ? { toolName: input.toolName } : {}),
    ...(input.pattern ? { pattern: input.pattern } : {}),
  });
  if (ex) {
    const receipt = renderExtraction(item, ex, byteLength(text), input.preface, input.partialOf);
    const fitsBytes = worthIt(text.length, receipt.length);
    const fitsPreview = !input.compact || byteLength(receipt) <= PREVIEW_WINDOW;
    if (input.isError) {
      // On errors, only accept an extractor receipt when every error/failure line stayed verbatim.
      const errorsPreserved =
        ex.keptVerbatim === true &&
        !ex.dropped.some((d) => d.includes("past the")) &&
        !ex.body.includes("more error lines in this ");
      if (errorsPreserved && fitsBytes && fitsPreview) {
        return { kind: "replace", text: receipt, extractor: ex.extractor };
      }
      return cleanedOnly();
    }
    // In the marginal compression zone (10-55% byte drop), verify BPE token monotonicity so
    // formatting/markup overhead never increases billed tokens on non-error outputs.
    const fitsTokens =
      ex.keptVerbatim ||
      receipt.length < text.length * 0.45 ||
      item.tokens <= 0 ||
      receipt.length > 32_768 ||
      countTokens(receipt) < item.tokens;
    if (fitsBytes && fitsTokens && fitsPreview)
      return { kind: "replace", text: receipt, extractor: ex.extractor };
  }
  if (input.isError) return cleanedOnly();
  const baseFbBudget = input.compact ? PREVIEW_BUDGET : scaleFallbackBudget(HOOK_BUDGET, 1 - 0.55 * p);
  const fbBudget = input.compact ? PREVIEW_BUDGET : scaleFallbackBudget(baseFbBudget, scales?.fallback);
  const plan = fallbackPlan(cleaned, fbBudget, input.intent);
  if (!plan) return cleanedOnly();
  const receipt = renderReceipt(item, plan, byteLength(text), undefined, input.preface, input.partialOf);
  return worthIt(text.length, receipt.length)
    ? { kind: "replace", text: receipt, extractor: plan.extractor }
    : cleanedOnly();
}
