import type { AgentCapabilities, SieveEvent, SieveReply, ToolFamily, ToolRef } from "@sieve/protocol";

/**
 * Qwen Code adapter. Mapping read from Qwen Code's hooks documentation (docs/users/features/hooks) and its
 * installed 0.26 bundle, not from a recorded live session: it is a "preview" adapter.
 *
 * What Qwen Code allows, and why Sieve uses only part of it:
 * - PostToolUse can append `additionalContext` to the result but cannot replace the result, so Sieve never
 *   replaces Qwen tool output (replace: "none"). Output is archived and searchable, and the agent can call
 *   sieve_run directly.
 * - UserPromptSubmit carries `submitted_prompt` only when the user typed the text. Retries, continuations and
 *   channel turns omit it, and the docs forbid rebuilding it from `prompt`, so those turns are not prompts here.
 * - PreToolUse `permissionDecision` is "allow", "deny" or "ask"; the reason goes to the model or the user.
 * - `<` and `>` in additionalContext are escaped by Qwen; Sieve's text uses neither.
 */
export const AGENT = "qwen-code";

export const HOOK_EVENTS = {
  SessionStart: "session.start",
  UserPromptSubmit: "prompt.submit",
  PreToolUse: "tool.before",
  PostToolUse: "tool.after",
  PreCompact: "compact.before",
  SubagentStart: "subagent.start",
  Stop: "turn.end",
  SessionEnd: "session.end",
} as const;
export type QwenHookEvent = keyof typeof HOOK_EVENTS;

export const capabilities: AgentCapabilities = {
  replace: "none",
  route: true,
  contextAt: ["session.start", "prompt.submit", "tool.after"],
  deny: true,
  ask: true,
  events: Object.values(HOOK_EVENTS),
  compaction: "reliable",
  support: "preview",
};

interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  agent_id?: string;
  source?: string;
  prompt?: string;
  submitted_prompt?: unknown;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  trigger?: string;
  reason?: string;
}

const FAMILY: Record<string, ToolFamily> = {
  run_shell_command: "shell",
  read_file: "read",
  write_file: "edit",
  edit: "edit",
  notebook_edit: "edit",
  grep_search: "search",
  glob: "search",
  list_directory: "search",
  web_fetch: "web",
  web_search: "web",
};

export function toolRef(name: string): ToolRef {
  if (name.startsWith("mcp__")) {
    const server = name.split("__")[1];
    return { name, family: "mcp", ...(server ? { server } : {}) };
  }
  return { name, family: FAMILY[name] ?? "other" };
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const partText = (p: unknown): string =>
  typeof p === "string"
    ? p
    : p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
      ? (p as { text: string }).text
      : "";

/** llmContent is a string or an array of parts, and it is what the model reads; returnDisplay is the fallback. */
export function outputText(response: unknown): { text: string; isError: boolean } {
  if (typeof response === "string") return { text: response, isError: false };
  const r = asRecord(response);
  if (!r) return { text: "", isError: false };
  const isError = r.error !== undefined && r.error !== null;
  for (const c of [r.llmContent, r.returnDisplay]) {
    if (typeof c === "string" && c) return { text: c, isError };
    if (Array.isArray(c)) {
      const text = c.map(partText).filter(Boolean).join("\n");
      if (text) return { text, isError };
    }
  }
  return { text: "", isError };
}

/** read_file: `file_path`, optional `offset`/`limit`. A full read has neither. */
export function readRequest(input: unknown): { path: string; full: boolean } | null {
  const i = asRecord(input);
  if (!i || typeof i.file_path !== "string") return null;
  return { path: i.file_path, full: i.offset === undefined && i.limit === undefined };
}

/** Qwen truncates large reads and says "Showing lines X-Y of N total lines."; without that the read was whole. */
export function readWasWhole(response: unknown): boolean {
  return !/Showing lines \d+-\d+ of \d+ total lines\./.test(outputText(response).text);
}

export function editedPath(input: unknown): string | null {
  const i = asRecord(input);
  return i && typeof i.file_path === "string" ? i.file_path : null;
}

export const readHints = {
  again: "call read_file again",
  range: (from: number, to: number) => `Call read_file with offset ${from - 1} and limit ${to - from + 1}`,
};

/** todo_write: `todos: [{ content, status }]`. */
export function todoList(
  toolName: string,
  input: unknown,
): Array<{ content: string; status: string }> | null {
  if (toolName !== "todo_write") return null;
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

export function toEvent(eventName: string, raw: unknown, at: number): SieveEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as HookInput;
  const name = (input.hook_event_name ?? eventName) as QwenHookEvent;
  const base = {
    agent: AGENT,
    sessionId: input.session_id ?? "unknown",
    context: input.agent_id ? `sub:${input.agent_id}` : "main",
    cwd: input.cwd ?? process.cwd(),
    at,
  };
  switch (name) {
    case "SessionStart": {
      const s = input.source;
      return {
        kind: "session.start",
        base,
        source: s === "resume" || s === "clear" || s === "compact" ? s : "startup",
      };
    }
    case "UserPromptSubmit": {
      const text = typeof input.submitted_prompt === "string" ? input.submitted_prompt : "";
      return text.trim() ? { kind: "prompt.submit", base, prompt: text } : null;
    }
    case "PreToolUse":
      return { kind: "tool.before", base, tool: toolRef(input.tool_name ?? ""), input: input.tool_input };
    case "PostToolUse":
      return {
        kind: "tool.after",
        base,
        tool: toolRef(input.tool_name ?? ""),
        input: input.tool_input,
        output: outputText(input.tool_response),
        response: input.tool_response,
      };
    case "PreCompact":
      return { kind: "compact.before", base, trigger: input.trigger === "manual" ? "manual" : "auto" };
    case "SubagentStart":
      return { kind: "subagent.start", base };
    case "Stop":
      return { kind: "turn.end", base };
    case "SessionEnd":
      return { kind: "session.end", base, ...(input.reason ? { reason: input.reason } : {}) };
    default:
      return null;
  }
}

/** Qwen Code reads one JSON object from stdout; empty stdout means "no opinion". */
export function render(event: SieveEvent, reply: SieveReply, _raw: unknown): string {
  const hookEventName = Object.entries(HOOK_EVENTS).find(([, k]) => k === event.kind)?.[0];
  if (!hookEventName) return "";
  if (
    event.kind === "tool.before" &&
    reply.decision &&
    (reply.decision.action === "deny" || reply.decision.action === "ask")
  )
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName,
        permissionDecision: reply.decision.action,
        permissionDecisionReason: reply.decision.reason,
      },
    });
  if (reply.context && capabilities.contextAt.includes(event.kind as never))
    return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: reply.context } });
  return "";
}

export * from "./setup.ts";
