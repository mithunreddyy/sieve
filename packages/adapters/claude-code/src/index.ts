import { join } from "node:path";
import type {
  AgentCapabilities,
  SieveEvent,
  SieveReply,
  ToolFamily,
  ToolOutput,
  ToolRef,
} from "@sieve/protocol";

export const AGENT = "claude-code";

/** Hook events Sieve registers in Claude Code, with the shared event each maps to. */
export const HOOK_EVENTS = {
  SessionStart: "session.start",
  UserPromptSubmit: "prompt.submit",
  PreToolUse: "tool.before",
  PostToolUse: "tool.after",
  // A tool that started and failed (ADR 0033). Documented to take additionalContext but not a replaced
  // result; neither is verified by a live session yet.
  PostToolUseFailure: "tool.after",
  PreCompact: "compact.before",
  SubagentStart: "subagent.start",
  Stop: "turn.end",
  SessionEnd: "session.end",
} as const;
export type ClaudeHookEvent = keyof typeof HOOK_EVENTS;

export const capabilities: AgentCapabilities = {
  replace: "all",
  route: true,
  // tool.after: PostToolUse takes additionalContext next to a replaced output (both seen honoured live).
  contextAt: ["session.start", "prompt.submit", "subagent.start", "tool.after"],
  deny: true,
  ask: true,
  events: [...new Set(Object.values(HOOK_EVENTS))],
  compaction: "reliable",
  // SessionStart's "compact" matcher fires after every compaction (hooks reference); a canceled /compact sends only PreCompact.
  compactStart: true,
  support: "live",
};

interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  /** PostToolUseFailure: what went wrong (format depends on the tool), and whether the user interrupted. */
  error?: unknown;
  is_interrupt?: boolean;
  transcript_path?: string;
  trigger?: string;
  agent_type?: string;
  agent_id?: string;
  reason?: string;
}

const FAMILY: Record<string, ToolFamily> = {
  Bash: "shell",
  BashOutput: "shell",
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Grep: "search",
  Glob: "search",
  WebFetch: "web",
  WebSearch: "web",
};

/**
 * Sieve's MCP server as Claude Code names it when the Sieve plugin registers it:
 * `mcp__plugin_<plugin>_<server>__<tool>` (shape seen in real transcripts, e.g. mcp__plugin_figma_figma__…).
 * It must read as server "sieve", or Sieve would fold its own sieve_get output and Guard would re-check it.
 */
export const PLUGIN_NAME = "sieve";
const PLUGIN_SERVER = `plugin_${PLUGIN_NAME}_sieve`;

/**
 * A result Claude Code kept in a file (observed live, 2.1.319): its tool_response then carries
 * `persistedOutputPath` and `persistedOutputSize`, and `stdout` is only a prefix of the file.
 * The file lives in `<transcript without .jsonl>/tool-results/`, which is the only place Sieve
 * will read it from (the daemon checks).
 */
export function persistedOf(response: unknown, transcriptPath: unknown): ToolOutput["persisted"] | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
  const r = response as Record<string, unknown>;
  const total = r.persistedOutputSize;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  const file =
    typeof r.persistedOutputPath === "string" && r.persistedOutputPath ? r.persistedOutputPath : null;
  const dir =
    typeof transcriptPath === "string" && transcriptPath.endsWith(".jsonl")
      ? join(transcriptPath.slice(0, -".jsonl".length), "tool-results")
      : null;
  return { totalBytes: total, ...(file ? { file } : {}), ...(dir ? { dir } : {}) };
}

export function toolRef(name: string): ToolRef {
  if (name.startsWith("mcp__")) {
    const raw = name.split("__")[1];
    const server = raw === PLUGIN_SERVER ? "sieve" : raw;
    return { name, family: "mcp", ...(server ? { server } : {}) };
  }
  return { name, family: FAMILY[name] ?? "other" };
}

/** Flatten a tool_response into the text the model would read, plus an error flag. */
export function outputText(response: unknown): { text: string; isError: boolean } {
  if (response == null) return { text: "", isError: false };
  if (typeof response === "string") return { text: response, isError: false };
  if (Array.isArray(response)) return { text: blocksText(response), isError: false };
  if (typeof response === "object") {
    const r = response as Record<string, unknown>;
    const isError = r.is_error === true || r.isError === true || r.interrupted === true;
    if (typeof r.stdout === "string" || typeof r.stderr === "string") {
      const out = (r.stdout as string | undefined) ?? "";
      const err = (r.stderr as string | undefined) ?? "";
      return { text: err ? (out ? `${out}\n${err}` : err) : out, isError };
    }
    if (Array.isArray(r.content)) return { text: blocksText(r.content), isError };
    // Grep: {mode, filenames, content?}. The model sees content in content mode, else the file list.
    if (typeof r.mode === "string" && Array.isArray(r.filenames)) {
      return {
        text: r.mode === "content" && typeof r.content === "string" ? r.content : r.filenames.join("\n"),
        isError,
      };
    }
    if (typeof r.content === "string") return { text: r.content, isError };
    // WebFetch: {bytes, code, codeText, durationMs, result, url} (seen in real transcripts). The model
    // sees `result`; before this, the whole object was archived as JSON and could not be written back.
    if (typeof r.result === "string") return { text: r.result, isError };
    if (
      r.file &&
      typeof r.file === "object" &&
      typeof (r.file as { content?: unknown }).content === "string"
    ) {
      return { text: (r.file as { content: string }).content, isError };
    }
    return { text: JSON.stringify(response, null, 2), isError };
  }
  return { text: String(response), isError: false };
}

function blocksText(blocks: unknown[]): string {
  return blocks
    .map((b) =>
      b && typeof b === "object" && (b as { type?: string }).type === "text"
        ? String((b as { text?: unknown }).text ?? "")
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

/**
 * Build a replacement in the same shape as the original tool_response, so Claude Code
 * renders it like the real result. Returns undefined when the shape is not one we know
 * how to rewrite safely; the original then passes through (it is still archived).
 */
export function replacementFor(response: unknown, text: string): unknown | undefined {
  if (typeof response === "string" || response == null) return text;
  if (Array.isArray(response)) return [{ type: "text", text }];
  if (typeof response === "object") {
    const r = response as Record<string, unknown>;
    if ("stdout" in r || "stderr" in r) return { ...r, stdout: text, stderr: "" };
    if (Array.isArray(r.content)) return { ...r, content: [{ type: "text", text }] };
    if (typeof r.mode === "string" && Array.isArray(r.filenames))
      return r.mode === "content" ? { ...r, content: text } : undefined;
    if (typeof r.content === "string") return { ...r, content: text };
    if (typeof r.result === "string") return { ...r, result: text };
  }
  // An unknown shape: replacing it with a bare string could break how the agent renders it.
  return undefined;
}

/** Can a receipt be written back into this result? If not, nothing may be counted as saved. */
export const canReplaceOutput = (response: unknown): boolean => replacementFor(response, "") !== undefined;

/** Claude Code's Read input: a full read has no offset, limit or pages. */
export function readRequest(input: unknown): { path: string; full: boolean } | null {
  if (!input || typeof input !== "object") return null;
  const i = input as { file_path?: unknown; offset?: unknown; limit?: unknown; pages?: unknown };
  if (typeof i.file_path !== "string") return null;
  return {
    path: i.file_path,
    full: i.offset === undefined && i.limit === undefined && i.pages === undefined,
  };
}

/** Path written by an editing tool (Edit, MultiEdit, Write, NotebookEdit). */
export function editedPath(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const i = input as { file_path?: unknown; notebook_path?: unknown };
  return typeof i.file_path === "string"
    ? i.file_path
    : typeof i.notebook_path === "string"
      ? i.notebook_path
      : null;
}

/** For a Read result: did the agent get the whole file? */
export function readWasWhole(response: unknown): boolean {
  const f = (response as { file?: { startLine?: number; numLines?: number; totalLines?: number } } | null)
    ?.file;
  if (!f || typeof f.numLines !== "number" || typeof f.totalLines !== "number") return false;
  return (f.startLine ?? 1) <= 1 && f.numLines >= f.totalLines;
}

export interface AnsweredQuestion {
  header?: string;
  question: string;
  answer: string;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/**
 * Answers the user gave through AskUserQuestion. The tool's input lists `questions`; the
 * answers are keyed by question text, in the result or (filled in by the permission prompt)
 * in the input. Shape from the tool's schema; not yet checked against a live session in CI.
 */
export function answeredQuestions(toolName: string, input: unknown, response: unknown): AnsweredQuestion[] {
  if (toolName !== "AskUserQuestion") return [];
  const i = asRecord(input);
  const r = asRecord(response);
  const qs = (
    Array.isArray(r?.questions) ? r.questions : Array.isArray(i?.questions) ? i.questions : []
  ) as unknown[];
  const answers = asRecord(r?.answers) ?? asRecord(i?.answers) ?? {};
  const notes = asRecord(r?.annotations) ?? asRecord(i?.annotations) ?? {};
  const out: AnsweredQuestion[] = [];
  for (const q of qs) {
    const qr = asRecord(q);
    if (!qr || typeof qr.question !== "string") continue;
    const a = answers[qr.question];
    const answer = Array.isArray(a) ? a.map(String).join(", ") : typeof a === "string" ? a : "";
    if (!answer.trim()) continue;
    const note = asRecord(notes[qr.question])?.notes;
    out.push({
      ...(typeof qr.header === "string" && qr.header ? { header: qr.header } : {}),
      question: qr.question,
      answer: typeof note === "string" && note.trim() ? `${answer} (note: ${note.trim()})` : answer,
    });
  }
  return out;
}

/** The plan text of an approved ExitPlanMode call (the tool succeeds only when the user approves). */
export function approvedPlan(toolName: string, input: unknown, response: unknown): string | null {
  if (toolName !== "ExitPlanMode") return null;
  const plan = asRecord(response)?.plan ?? asRecord(input)?.plan;
  return typeof plan === "string" && plan.trim() ? plan : null;
}

/** The todo list written by TodoWrite: its open items are the session's next steps. */
export function todoList(
  toolName: string,
  input: unknown,
): Array<{ content: string; status: string }> | null {
  if (toolName !== "TodoWrite") return null;
  const todos = asRecord(input)?.todos;
  if (!Array.isArray(todos)) return null;
  return todos
    .map(asRecord)
    .filter((t): t is Record<string, unknown> => !!t && typeof t.content === "string")
    .map((t) => ({
      content: t.content as string,
      status: typeof t.status === "string" ? t.status : "pending",
    }));
}

/** How this agent asks for the rest of a file (wording used in smart-read messages). */
export const readHints = {
  again: "read it again",
  range: (from: number, to: number) => `Read with offset ${from} and limit ${to - from + 1}`,
};

export function toEvent(eventName: string, raw: unknown, at: number): SieveEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as HookInput;
  // Cursor imports Claude Code hook configs and runs the same command with its own payload
  // (conversation_id, no session_id). Those calls belong to the Cursor adapter, not to a
  // phantom Claude Code session.
  if (typeof input.session_id !== "string" || !input.session_id) return null;
  const name = (input.hook_event_name ?? eventName) as ClaudeHookEvent;
  const base = {
    agent: AGENT,
    sessionId: input.session_id,
    // agent_id is present only inside subagents, which have their own context window.
    context: input.agent_id ? `sub:${input.agent_id}` : "main",
    cwd: input.cwd ?? process.cwd(),
    at,
    ...(typeof input.transcript_path === "string" ? { transcriptPath: input.transcript_path } : {}),
  };
  switch (name) {
    case "SessionStart": {
      const s = input.source;
      const source = s === "resume" || s === "clear" || s === "compact" ? s : "startup";
      return { kind: "session.start", base, source };
    }
    case "UserPromptSubmit":
      return { kind: "prompt.submit", base, prompt: input.prompt ?? "" };
    case "PreToolUse":
      return { kind: "tool.before", base, tool: toolRef(input.tool_name ?? ""), input: input.tool_input };
    case "PostToolUse": {
      const persisted = persistedOf(input.tool_response, input.transcript_path);
      return {
        kind: "tool.after",
        base,
        tool: toolRef(input.tool_name ?? ""),
        input: input.tool_input,
        output: { ...outputText(input.tool_response), ...(persisted ? { persisted } : {}) },
        response: input.tool_response,
      };
    }
    case "PostToolUseFailure":
      // Archived and logged, never replaced: this event has no way to change what the model sees.
      // A user interrupt is not marked as an error by the adapter (the session log may still flag
      // a shell command whose text carries error lines).
      return {
        kind: "tool.after",
        base,
        tool: toolRef(input.tool_name ?? ""),
        input: input.tool_input,
        output: {
          text:
            typeof input.error === "string"
              ? input.error
              : input.error == null
                ? ""
                : JSON.stringify(input.error),
          isError: input.is_interrupt !== true,
        },
        noReplace: true,
      };
    case "PreCompact":
      return { kind: "compact.before", base, trigger: input.trigger === "manual" ? "manual" : "auto" };
    case "SubagentStart":
      return {
        kind: "subagent.start",
        base,
        ...(input.agent_type ? { subagentType: input.agent_type } : {}),
      };
    case "Stop":
      return { kind: "turn.end", base };
    case "SessionEnd":
      return { kind: "session.end", base, ...(input.reason ? { reason: input.reason } : {}) };
    default:
      return null;
  }
}

/** Turn a pipeline reply into the JSON Claude Code reads from the hook's stdout. */
export function render(event: SieveEvent, reply: SieveReply, raw: unknown): string {
  const failure = event.kind === "tool.after" && event.noReplace === true;
  const hookEventName = failure
    ? "PostToolUseFailure"
    : Object.entries(HOOK_EVENTS).find(([, k]) => k === event.kind)?.[0];
  if (!hookEventName) return "";
  const out: Record<string, unknown> = { hookEventName };
  if (reply.context && capabilities.contextAt.includes(event.kind as never))
    out.additionalContext = reply.context;
  if (event.kind === "tool.after" && !failure && reply.replaceOutput !== undefined) {
    const replaced = replacementFor((raw as HookInput).tool_response, reply.replaceOutput);
    if (replaced !== undefined) out.updatedToolOutput = replaced;
  }
  if (event.kind === "tool.before" && reply.decision) {
    out.permissionDecision = reply.decision.action;
    out.permissionDecisionReason = reply.decision.reason;
  }
  if (Object.keys(out).length === 1) return "";
  return JSON.stringify({ hookSpecificOutput: out });
}

export * from "./setup.ts";
