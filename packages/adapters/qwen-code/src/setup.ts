import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AgentSetup,
  type BaseSetupOptions,
  type FileChange,
  type HookSettings,
  hookCommand,
  jsonChange,
  missingHooks,
  readJson,
  stripHooks,
  withHooks,
} from "@sieve/adapter-kit";

export interface QwenSetupOptions extends BaseSetupOptions {
  /** User settings file (default ~/.qwen/settings.json). Hooks and MCP servers both live here. */
  settingsFile?: string;
}

const AGENT = "qwen-code";
const EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "SubagentStart",
  "Stop",
  "SessionEnd",
];
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse"]);
const MCP_NAME = "sieve";
/** Qwen Code reads a command hook's timeout in seconds (a value of 1000 or more is read as milliseconds). */
const TIMEOUT_S = 5;

const settingsPath = (o: QwenSetupOptions) =>
  o.settingsFile ?? join(o.home ?? homedir(), ".qwen", "settings.json");

export function planSetup(o: QwenSetupOptions, remove = false): FileChange[] {
  const file = settingsPath(o);
  const cur = readJson(file);
  let next: Record<string, unknown> = remove
    ? stripHooks(cur.value as HookSettings, AGENT)
    : withHooks(
        cur.value as HookSettings,
        AGENT,
        o.shimPath,
        EVENTS.map((event) => ({
          event,
          name: "sieve",
          timeout: TIMEOUT_S,
          ...(TOOL_EVENTS.has(event) ? { matcher: ".*" } : {}),
        })),
      );
  const servers = { ...((next.mcpServers as Record<string, unknown>) ?? {}) };
  if (remove) delete servers[MCP_NAME];
  else servers[MCP_NAME] = { command: o.sievePath, args: [...(o.sieveArgs ?? []), "mcp"] };
  next = { ...next, mcpServers: servers };
  if (Object.keys(servers).length === 0) delete next.mcpServers;
  const summary = remove
    ? ["remove Sieve hook entries", `remove MCP server "${MCP_NAME}"`]
    : [
        ...EVENTS.map((e) => `hook ${e} → ${hookCommand(o.shimPath, AGENT, e)}`),
        `MCP server "${MCP_NAME}" → ${o.sievePath} mcp`,
      ];
  const c = jsonChange(file, cur, next, summary, remove);
  return c ? [c] : [];
}

export function verifySetup(o: QwenSetupOptions): string[] {
  const file = settingsPath(o);
  let s: HookSettings;
  try {
    s = readJson(file).value as HookSettings;
  } catch (e) {
    return [`cannot read ${file}: ${(e as Error).message}`];
  }
  const problems = missingHooks(s, AGENT, EVENTS).map((ev) => `hook ${ev} is not registered`);
  if ((s as Record<string, unknown>).disableAllHooks === true)
    problems.push(`hooks are turned off (disableAllHooks = true in ${file})`);
  if (!existsSync(o.shimPath)) problems.push(`shim not found at ${o.shimPath}`);
  const entry = (s.mcpServers as Record<string, { command?: string }> | undefined)?.[MCP_NAME];
  if (!entry) problems.push(`MCP server "${MCP_NAME}" is not registered`);
  else if (entry.command && !existsSync(entry.command))
    problems.push(`MCP command not found: ${entry.command}`);
  return problems;
}

export const setupSpec: AgentSetup<QwenSetupOptions> = {
  agent: AGENT,
  support: "preview",
  detect: (home = homedir()) => existsSync(join(home, ".qwen")) || !!Bun.which("qwen"),
  plan: planSetup,
  verify: verifySetup,
};
