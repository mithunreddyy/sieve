/**
 * Request transforms for the local proxy (slice 10). Each takes a parsed request body and
 * returns a changed copy plus what it did. They never throw to the caller's request: the server
 * wraps them and sends the original bytes if anything goes wrong.
 *
 * What is touched: tool descriptions (cut), tool results (replaced by a receipt, original archived),
 * cache marks (added only in free slots). What is never touched: user text, assistant text,
 * thinking blocks and their signatures, tool calls and their inputs (so file edits are intact),
 * and the results of edit tools and of failed calls.
 */

import { BlockIndex, countTokens, dedupRender } from "@sieve/core";

// biome-ignore lint/suspicious/noExplicitAny: provider request bodies are open-ended JSON
type Json = any;

export interface ProxyLimits {
  trimDescriptionBytes: number;
  foldResultBytes: number;
  archiveAt: number;
  archiveStep: number;
  keepRecentMessages: number;
  addCacheMarks: boolean;
  foldHistory: boolean;
  trimTools: boolean;
  /** Append TERSE_NOTE to the system prompt (Anthropic; ADR 0028). */
  terse?: boolean;
}

/**
 * The terse-output note (ADR 0028). A fixed string: the same bytes on every request, appended at the
 * end of the system prompt and before Sieve's cache mark, so the cached prefix stays stable.
 */
export const TERSE_NOTE =
  "Keep replies short: lead with the answer or the action, do not restate the request, earlier context or tool output, and skip closing summaries unless asked.";

/**
 * The holdout arm of a conversation: a hash of its system prompt and first message, so every request
 * of one conversation lands in the same arm, whatever the session key falls back to.
 */
export function terseArm(body: Json, holdout: number): "terse" | "control" {
  const seed = JSON.stringify(body?.system ?? "") + JSON.stringify(body?.messages?.[0] ?? "");
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
  return (h >>> 0) / 2 ** 32 < holdout ? "control" : "terse";
}

function appendTerse(body: Json): void {
  if (typeof body.system === "string" && body.system.length) body.system = `${body.system}\n\n${TERSE_NOTE}`;
  else if (Array.isArray(body.system) && body.system.length)
    body.system.push({ type: "text", text: TERSE_NOTE });
  else body.system = TERSE_NOTE;
}

/** What the transforms need from the archive. Implemented over a ProjectStore in the server. */
export interface Archiver {
  /** Archive `text` and return a receipt for it, or null if a receipt would not be shorter. */
  receipt(
    text: string,
    meta: { tool?: string; command?: string; minReplaceBytes?: number },
  ): { text: string; id: string } | null;
  /** Archive `text` and return its id. */
  archive(text: string): string;
}

export interface Stats {
  trimmedBytes: number;
  folded: number;
  deduped: number;
  archived: number;
  marksAdded: number;
  /** Count of volatile prefix patterns (timestamps, UUIDs, request IDs) detected in system/tools. */
  volatilePrefix: number;
  /** Prefix compactions deferred because provider KV-cache rewrite penalty outweighed multi-turn savings. */
  cacheDeferred: number;
  /** Approximate net input tokens saved across schema trimming, folding, dedup, and archiving. */
  tokensSaved: number;
  /** Full definitions of tools whose description was cut. */
  schemas: Array<{ name: string; definition: Json }>;
}
const fresh = (): Stats => ({
  trimmedBytes: 0,
  folded: 0,
  deduped: 0,
  archived: 0,
  marksAdded: 0,
  volatilePrefix: 0,
  cacheDeferred: 0,
  tokensSaved: 0,
  schemas: [],
});

const EDIT_TOOL =
  /^(edit|write|multiedit|notebookedit|apply_patch|str_replace\w*|create_file|replace\w*|insert\w*)$/i;
const RECEIPT = /\[sieve (s_[a-z2-7]+)\]/;
const ARCHIVED = /^\[sieve archived /;

/** Context window by model name, in tokens. A guess from the name; override with `archive_at`. */
export function contextWindow(model: string | undefined): number {
  const m = (model ?? "").toLowerCase();
  if (/1m|gemini|gpt-4\.1/.test(m)) return 1_000_000;
  if (/claude|sonnet|opus|haiku|fable/.test(m)) return 200_000;
  if (/gpt-5|o3|o4/.test(m)) return 400_000;
  if (/llama|qwen|mistral|deepseek|gemma/.test(m)) return 128_000;
  return 128_000;
}

/** ~3.6 characters per token: cheap, and only used to decide when to archive. */
export const approxTokens = (s: string) => Math.ceil(s.length / 3.6);

// ------------------------------------------------------------------ tool schemas

/** Cut a description at a sentence boundary under `max` bytes, and say where the full text is. */
export function trimDescription(desc: string, max: number, name: string): string {
  if (Buffer.byteLength(desc) <= max) return desc;
  const suffix = ` […] (full text: sieve_schema {"tool":${JSON.stringify(name)}})`;
  const room = Math.max(100, max - Buffer.byteLength(suffix));
  // work in characters, then back off until the bytes fit
  let head = desc.slice(0, room);
  while (Buffer.byteLength(head) > room) head = head.slice(0, -1);
  const sentence = Math.max(
    head.lastIndexOf(". "),
    head.lastIndexOf("! "),
    head.lastIndexOf("? "),
    head.lastIndexOf(".\n"),
  );
  if (sentence > room * 0.4) head = head.slice(0, sentence + 1);
  else {
    const word = head.lastIndexOf(" ");
    if (word > room * 0.6) head = head.slice(0, word);
  }
  return head.trimEnd() + suffix;
}

function trimOne(
  tool: Json,
  get: () => string | undefined,
  set: (s: string) => void,
  name: string,
  max: number,
  st: Stats,
) {
  const d = get();
  if (typeof d !== "string" || Buffer.byteLength(d) <= max) return;
  const t = trimDescription(d, max, name);
  if (t === d) return;
  st.schemas.push({ name, definition: structuredClone(tool) });
  st.trimmedBytes += Buffer.byteLength(d) - Buffer.byteLength(t);
  set(t);
}

function trimAnthropicTools(body: Json, max: number, st: Stats) {
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (
      !t ||
      typeof t.name !== "string" ||
      t.type?.startsWith?.("computer") ||
      t.type?.startsWith?.("bash_") ||
      t.type?.startsWith?.("text_editor")
    )
      continue;
    trimOne(
      t,
      () => t.description,
      (s) => (t.description = s),
      t.name,
      max,
      st,
    );
  }
}
function trimOpenAITools(body: Json, max: number, st: Stats) {
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    const f = t?.function;
    if (f && typeof f.name === "string")
      trimOne(
        t,
        () => f.description,
        (s) => (f.description = s),
        f.name,
        max,
        st,
      );
  }
}
function trimGeminiTools(body: Json, max: number, st: Stats) {
  for (const t of Array.isArray(body.tools) ? body.tools : [])
    for (const f of Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : [])
      if (typeof f?.name === "string")
        trimOne(
          f,
          () => f.description,
          (s) => (f.description = s),
          f.name,
          max,
          st,
        );
}

// ------------------------------------------------------------------ tool results

interface Slot {
  /** Index into messages. */
  msg: number;
  get(): string | null;
  set(text: string): void;
  tool: string | undefined;
  command: string | undefined;
}

function anthropicSlots(body: Json): Slot[] {
  const calls = new Map<string, { name: string; input: Json }>();
  const out: Slot[] = [];
  const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
  msgs.forEach((m, msg) => {
    if (!Array.isArray(m?.content)) return;
    for (const b of m.content) {
      if (b?.type === "tool_use" && typeof b.id === "string")
        calls.set(b.id, { name: String(b.name), input: b.input });
      if (b?.type !== "tool_result" || b.is_error) continue;
      const call = calls.get(b.tool_use_id);
      const content = b.content;
      let text: string | null = null;
      if (typeof content === "string") text = content;
      else if (
        Array.isArray(content) &&
        content.length &&
        content.every((x: Json) => x?.type === "text" && typeof x.text === "string")
      )
        text = content.map((x: Json) => x.text).join("\n");
      if (text === null) continue; // images and other blocks stay
      out.push({
        msg,
        get: () =>
          typeof b.content === "string" ? b.content : b.content.map((x: Json) => x.text).join("\n"),
        set: (s) => {
          b.content = s;
        },
        tool: call?.name,
        command: typeof call?.input?.command === "string" ? call.input.command : undefined,
      });
    }
  });
  return out;
}

function openaiSlots(body: Json): Slot[] {
  const calls = new Map<string, { name: string; args: Json }>();
  const out: Slot[] = [];
  const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
  msgs.forEach((m, msg) => {
    for (const c of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
      let args: Json = {};
      try {
        args = JSON.parse(c?.function?.arguments ?? "{}");
      } catch {}
      if (typeof c?.id === "string") calls.set(c.id, { name: String(c?.function?.name), args });
    }
    if (m?.role !== "tool" || typeof m.content !== "string") return;
    const call = calls.get(m.tool_call_id);
    out.push({
      msg,
      get: () => m.content,
      set: (s) => {
        m.content = s;
      },
      tool: call?.name,
      command: typeof call?.args?.command === "string" ? call.args.command : undefined,
    });
  });
  return out;
}

function geminiSlots(body: Json): Slot[] {
  const calls = new Map<string, { name: string; args: Json }>();
  const out: Slot[] = [];
  const contents: Json[] = Array.isArray(body.contents) ? body.contents : [];
  contents.forEach((c, msg) => {
    for (const p of Array.isArray(c?.parts) ? c.parts : []) {
      const fc = p?.functionCall;
      if (fc && typeof fc.name === "string") {
        calls.set(fc.name, {
          name: fc.name,
          args: fc.args && typeof fc.args === "object" ? fc.args : {},
        });
      }
      const fr = p?.functionResponse;
      if (!fr || typeof fr !== "object") continue;
      const call = typeof fr.name === "string" ? calls.get(fr.name) : undefined;
      const resp = fr.response;
      const key =
        resp && typeof resp === "object"
          ? (["output", "result", "content"].find((k) => typeof resp[k] === "string") ?? null)
          : null;
      if (typeof resp !== "string" && !key) continue;
      out.push({
        msg,
        get: () => (typeof fr.response === "string" ? fr.response : fr.response[key!]),
        set: (s) => {
          if (typeof fr.response === "string") fr.response = s;
          else fr.response[key!] = s;
        },
        tool: typeof fr.name === "string" ? fr.name : call?.name,
        command: typeof call?.args?.command === "string" ? call.args.command : undefined,
      });
    }
  });
  return out;
}

function eligible(s: Slot): boolean {
  return !(s.tool && EDIT_TOOL.test(s.tool));
}

/** Replace large results with receipts, the first time they are seen. Deterministic, so a replayed history is unchanged. */
function foldResults(slots: Slot[], a: Archiver, minBytes: number, st: Stats) {
  for (const s of slots) {
    const text = s.get();
    if (
      text === null ||
      Buffer.byteLength(text) < minBytes ||
      !eligible(s) ||
      RECEIPT.test(text) ||
      ARCHIVED.test(text)
    )
      continue;
    const r = a.receipt(text, {
      ...(s.tool ? { tool: s.tool } : {}),
      ...(s.command ? { command: s.command } : {}),
    });
    if (!r) continue;
    s.set(r.text);
    st.folded++;
  }
}

/**
 * KV-cache break-even test: mutating a message strictly before an active cache checkpoint forces
 * cache-write recomputation (~0.25× write surcharge + lost hit on tail tokens) vs amortized 0.1×
 * cached-read savings across `horizon` expected remaining turns.
 */
export function cacheBreakEven(recomputeTokens: number, savedTokens: number, horizon = 6): boolean {
  if (recomputeTokens <= 0) return true;
  return savedTokens * horizon * 0.1 > recomputeTokens * 0.25;
}

function latestCachedMsgIndex(body: Json): number {
  const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
  let last = -1;
  const hasMark = (x: Json): boolean => {
    if (Array.isArray(x)) return x.some(hasMark);
    if (x && typeof x === "object") {
      if (x.cache_control) return true;
      for (const k of Object.keys(x)) if (hasMark(x[k])) return true;
    }
    return false;
  };
  for (let i = 0; i < msgs.length; i++) if (hasMark(msgs[i])) last = i;
  return last;
}

/**
 * Progressive tiered compaction for older medium results (1.5 KB – foldResultBytes) outside
 * the recent live window, stepped by `archiveStep` and gated by KV-cache break-even economics.
 */
function compactOlderResults(
  body: Json,
  slots: Slot[],
  total: number,
  window: number,
  lim: ProxyLimits,
  a: Archiver,
  st: Stats,
  msgCount: number,
) {
  if (!lim.foldHistory || lim.foldResultBytes > 65_536) return;
  if (total <= window * Math.min(0.35, lim.archiveAt * 0.65)) return;
  const cutoff = msgCount - lim.keepRecentMessages;
  const minBytes = Math.min(lim.foldResultBytes, 1500);
  const cands = slots.filter((s) => {
    const t = s.get();
    return (
      t !== null &&
      s.msg < cutoff &&
      eligible(s) &&
      Buffer.byteLength(t) >= minBytes &&
      !RECEIPT.test(t) &&
      !ARCHIVED.test(t)
    );
  });
  if (!cands.length) return;

  const cachedAt = latestCachedMsgIndex(body);
  let active = cands;
  if (cachedAt >= 0 && total <= window * lim.archiveAt) {
    const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
    const prefixCands = cands.filter((s) => s.msg <= cachedAt);
    if (prefixCands.length >= lim.archiveStep) {
      const earliest = prefixCands[0]!.msg;
      let recomputeTokens = 0;
      for (let i = earliest + 1; i <= cachedAt && i < msgs.length; i++) {
        recomputeTokens += approxTokens(JSON.stringify(msgs[i]));
      }
      const estSaved = prefixCands.reduce((n, s) => n + Math.floor(approxTokens(s.get() ?? "") * 0.55), 0);
      if (!cacheBreakEven(recomputeTokens, estSaved)) {
        st.cacheDeferred++;
        active = cands.filter((s) => s.msg > cachedAt);
      }
    }
  }

  const stepN = Math.floor(active.length / lim.archiveStep) * lim.archiveStep;
  for (const s of active.slice(0, stepN)) {
    const text = s.get()!;
    const r = a.receipt(text, {
      ...(s.tool ? { tool: s.tool } : {}),
      ...(s.command ? { command: s.command } : {}),
      minReplaceBytes: minBytes - 1,
    });
    if (!r || countTokens(r.text) >= countTokens(text)) continue;
    s.set(r.text);
    st.folded++;
  }
}

/**
 * Cross-message block deduplication in chronological order: older results are indexed first
 * and never mutated by newer ones, so the KV-cache prefix stays byte-identical across turns.
 */
function dedupHistory(slots: Slot[], a: Archiver, st: Stats) {
  const idx = new BlockIndex();
  for (const s of slots) {
    const text = s.get();
    if (!text || !eligible(s) || RECEIPT.test(text) || ARCHIVED.test(text)) continue;
    const ls = text.split("\n");
    if (ls.length < 8) continue;
    const runs = idx.find(ls);
    if (runs.length) {
      const id = a.archive(text);
      const rendered = dedupRender(ls, runs, id);
      if (rendered.length < text.length * 0.9 && countTokens(rendered) < countTokens(text)) {
        s.set(rendered);
        st.deduped++;
        continue;
      }
    }
    idx.add(a.archive(text), ls);
  }
}

const CONTEXT_BLOCK_RE = /<(document|documents|context|file|rag|retrieved)\b[\s\S]*?<\/\1>/gi;

/** Compress embedded RAG/file context tags inside user messages while leaving instructions intact. */
function foldUserContext(body: Json, a: Archiver, st: Stats) {
  const compressText = (raw: string): string => {
    if (raw.length < 6000 || RECEIPT.test(raw)) return raw;
    let changed = false;
    const replaced = raw.replace(CONTEXT_BLOCK_RE, (block, tag: string) => {
      if (Buffer.byteLength(block) < 4096) return block;
      const r = a.receipt(block, {});
      if (!r || countTokens(r.text) >= countTokens(block)) return block;
      changed = true;
      st.folded++;
      return `<${tag} compressed="true">\n${r.text}\n</${tag}>`;
    });
    return changed ? replaced : raw;
  };
  const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
  for (const m of msgs) {
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") m.content = compressText(m.content);
    else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "text" && typeof b.text === "string") b.text = compressText(b.text);
      }
    }
  }
  const contents: Json[] = Array.isArray(body.contents) ? body.contents : [];
  for (const c of contents) {
    if (c?.role && c.role !== "user") continue;
    for (const p of Array.isArray(c?.parts) ? c.parts : []) {
      if (typeof p?.text === "string" && !p.functionResponse) p.text = compressText(p.text);
    }
  }
}

const VOLATILE_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:request_id|trace_id|nonce)[=:]\s*\S+/gi;

/** CacheAligner diagnostic: count volatile tokens in system/tools that can bust provider KV caches. */
function detectVolatilePrefix(body: Json): number {
  const s =
    JSON.stringify({
      system: body.system,
      systemInstruction: body.systemInstruction,
      tools: body.tools,
    }) ?? "";
  return s.match(VOLATILE_RE)?.length ?? 0;
}

/**
 * Past the threshold, archive old results in fixed steps: the oldest `k` results (k a multiple of
 * `step`) are replaced by one-line pointers. Because k only grows as history grows, the request
 * prefix changes once per step rather than on every turn, which keeps provider caches warm.
 */
function archiveOld(
  slots: Slot[],
  total: number,
  window: number,
  lim: ProxyLimits,
  a: Archiver,
  st: Stats,
  forceTokens = 0,
  msgCount = Infinity,
) {
  const target = (lim.archiveAt - 0.1) * window;
  const need = forceTokens > 0 ? forceTokens : total - target;
  if (need <= 0 && forceTokens <= 0) return;
  if (total <= lim.archiveAt * window && forceTokens <= 0) return;
  const cutoff = msgCount - lim.keepRecentMessages;
  const cands = slots.filter((s) => {
    const t = s.get();
    if (!t || s.msg >= cutoff || !eligible(s) || ARCHIVED.test(t) || t.length <= 400) return false;
    // Skip sparse/low-token items where the archive marker itself (~60 tokens) would cost more.
    return approxTokens(t.replace(/\s+/g, " ").trim()) > 75;
  });
  let saved = 0;
  let k = 0;
  while (k < cands.length && saved < need) {
    const text = cands[k]!.get() ?? "";
    saved += Math.max(0, approxTokens(text) - 60);
    k++;
  }
  k = Math.min(cands.length, Math.ceil(k / lim.archiveStep) * lim.archiveStep);
  for (const s of cands.slice(0, k)) {
    const text = s.get() ?? "";
    const id = RECEIPT.exec(text)?.[1] ?? a.archive(text);
    const first = text.replace(/\s+/g, " ").trim().slice(0, 100);
    const replacement = `[sieve archived an older tool result (${text.length.toLocaleString("en-US")} characters): sieve_get {"id":"${id}"}] ${first}…`;
    if (replacement.length >= text.length) continue;
    s.set(replacement);
    st.archived++;
  }
}

// ------------------------------------------------------------------ cache marks (Anthropic)

function countMarks(body: Json): number {
  let n = 0;
  const walk = (x: Json) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") {
      if (x.cache_control) n++;
      for (const k of Object.keys(x)) if (k !== "cache_control") walk(x[k]);
    }
  };
  walk(body.system);
  walk(body.tools);
  walk(body.messages);
  return n;
}

const MAX_MARKS = 4;

/** Add Sieve's marks only in free slots, never touching the client's. Returns how many were added. */
export function addCacheMarks(body: Json): number {
  let free = MAX_MARKS - countMarks(body);
  let added = 0;
  const mark = { type: "ephemeral" };
  // 1. end of the system prompt
  if (free > 0 && body.system) {
    if (typeof body.system === "string" && body.system.length) {
      body.system = [{ type: "text", text: body.system, cache_control: mark }];
      free--;
      added++;
    } else if (
      Array.isArray(body.system) &&
      body.system.length &&
      !body.system.some((b: Json) => b?.cache_control)
    ) {
      const last = body.system[body.system.length - 1];
      if (last && typeof last === "object") {
        last.cache_control = mark;
        free--;
        added++;
      }
    }
  }
  // 2. end of the tool list
  if (
    free > 0 &&
    Array.isArray(body.tools) &&
    body.tools.length &&
    !body.tools.some((t: Json) => t?.cache_control)
  ) {
    const last = body.tools[body.tools.length - 1];
    if (last && typeof last === "object" && !last.type?.startsWith?.("computer")) {
      last.cache_control = mark;
      free--;
      added++;
    }
  }
  // 3. the conversation so far (everything before the newest user turn; never mark thinking blocks)
  if (free > 0 && Array.isArray(body.messages) && body.messages.length >= 3) {
    const m = body.messages[body.messages.length - 2];
    if (m && Array.isArray(m.content) && m.content.length) {
      const target = [...m.content]
        .reverse()
        .find(
          (b: Json) => b && typeof b === "object" && b.type !== "thinking" && b.type !== "redacted_thinking",
        );
      if (target && !target.cache_control) {
        target.cache_control = mark;
        free--;
        added++;
      }
    } else if (m && typeof m.content === "string" && m.content.length) {
      m.content = [{ type: "text", text: m.content, cache_control: mark }];
      free--;
      added++;
    }
  }
  return added;
}

// ------------------------------------------------------------------ entry points

export interface Transformed {
  body: Json;
  stats: Stats;
}

function history(body: Json, slots: Slot[], lim: ProxyLimits, a: Archiver, st: Stats, force = 0) {
  const window = contextWindow(body.model);
  const n = Array.isArray(body.messages)
    ? body.messages.length
    : Array.isArray(body.contents)
      ? body.contents.length
      : 0;
  if (lim.foldHistory) {
    foldResults(slots, a, lim.foldResultBytes, st);
    dedupHistory(slots, a, st);
    foldUserContext(body, a, st);
  }
  const midTotal = approxTokens(JSON.stringify(body));
  if (lim.foldHistory && !force) compactOlderResults(body, slots, midTotal, window, lim, a, st, n);
  const total = approxTokens(JSON.stringify(body));
  if (lim.foldHistory || force) archiveOld(slots, total, window, lim, a, st, force, n);
}

export function transformAnthropic(
  input: Json,
  lim: ProxyLimits,
  a: Archiver,
  opts: { force?: number } = {},
): Transformed {
  const body = structuredClone(input);
  const before = approxTokens(JSON.stringify(body));
  const st = fresh();
  if (lim.trimTools) trimAnthropicTools(body, lim.trimDescriptionBytes, st);
  history(body, anthropicSlots(body), lim, a, st, opts.force ?? 0);
  st.tokensSaved = Math.max(0, before - approxTokens(JSON.stringify(body)));
  if (lim.terse) appendTerse(body);
  st.volatilePrefix = detectVolatilePrefix(body);
  if (lim.addCacheMarks) st.marksAdded = addCacheMarks(body);
  return { body, stats: st };
}

export function transformOpenAI(
  input: Json,
  lim: ProxyLimits,
  a: Archiver,
  opts: { force?: number } = {},
): Transformed {
  const body = structuredClone(input);
  const before = approxTokens(JSON.stringify(body));
  const st = fresh();
  if (lim.trimTools) trimOpenAITools(body, lim.trimDescriptionBytes, st);
  history(body, openaiSlots(body), lim, a, st, opts.force ?? 0);
  st.tokensSaved = Math.max(0, before - approxTokens(JSON.stringify(body)));
  st.volatilePrefix = detectVolatilePrefix(body);
  return { body, stats: st };
}

export function transformGemini(
  input: Json,
  lim: ProxyLimits,
  a?: Archiver,
  opts: { force?: number } = {},
): Transformed {
  const body = structuredClone(input);
  const before = approxTokens(JSON.stringify(body));
  const st = fresh();
  if (lim.trimTools) trimGeminiTools(body, lim.trimDescriptionBytes, st);
  if (a) history(body, geminiSlots(body), lim, a, st, opts.force ?? 0);
  st.tokensSaved = Math.max(0, before - approxTokens(JSON.stringify(body)));
  st.volatilePrefix = detectVolatilePrefix(body);
  return { body, stats: st };
}

/** Tokens a provider says the request had and its limit, from a "too long" refusal. */
export function parseTooLong(message: string): { actual: number; limit: number } | null {
  if (!/too long|context length|context_length|maximum context|exceed/i.test(message)) return null;
  const nums = [...message.matchAll(/\d[\d,]{3,}/g)]
    .map((m) => Number(m[0].replace(/,/g, "")))
    .filter((x) => x >= 1000);
  if (nums.length < 2) return null;
  const actual = Math.max(nums[0]!, nums[1]!);
  const limit = Math.min(nums[0]!, nums[1]!);
  return actual > limit ? { actual, limit } : null;
}
