import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Daemon } from "../src/index.ts";
import { freshHome, SHIM } from "./helpers.ts";

let env: ReturnType<typeof freshHome>;
let daemon: Daemon;
let repo: string;

beforeAll(async () => {
  env = freshHome();
  repo = join(env.home, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "limiter.ts"), "export const x = 1;\n");
  daemon = new Daemon({ idleMinutes: 0, log: () => {} });
  expect(await daemon.start()).toBe(true);
});
afterAll(async () => {
  await daemon.stop();
  env.cleanup();
});

async function hook(event: string, payload: Record<string, unknown>) {
  const p = Bun.spawn([SHIM, "qwen-code", event], {
    stdin: Buffer.from(JSON.stringify({ session_id: "Q1", cwd: repo, hook_event_name: event, ...payload })),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  return out ? JSON.parse(out) : null;
}
const shell = (cmd: string, llmContent: string) =>
  hook("PostToolUse", {
    tool_name: "run_shell_command",
    tool_input: { command: cmd },
    tool_response: { llmContent, returnDisplay: llmContent },
  });

describe("qwen-code through the shim", () => {
  test("large output is archived and never replaced; the prompt reaches the session log", async () => {
    expect(await hook("SessionStart", { source: "startup" })).toBeNull();
    expect(
      await hook("UserPromptSubmit", {
        prompt: "make the zanzibar tests pass",
        submitted_prompt: "make the zanzibar tests pass",
      }),
    ).toBeNull();
    const out = Array.from({ length: 2000 }, (_, i) => `PASS zanzibar ${i}`).join("\n");
    expect(await shell("npm test", out)).toBeNull();
    await daemon.ctx.queue.drain();
    const { store } = daemon.ctx.project(repo);
    expect(store.log.rows("Q1").map((r) => r.kind)).toEqual(["prompt", "command"]);
  });

  test("a turn without the user's own text is not logged as a prompt", async () => {
    const { store } = daemon.ctx.project(repo);
    const before = store.log.rows("Q1").length;
    await hook("UserPromptSubmit", { prompt: "an automated continuation" });
    await daemon.ctx.queue.drain();
    expect(store.log.rows("Q1").length).toBe(before);
  });

  test("hooks are recorded under qwen-code", async () => {
    expect(
      daemon
        .status()
        .agents.find((a) => a.agent === "qwen-code")
        ?.events.map((e) => e.event),
    ).toContain("PostToolUse");
  });
});
