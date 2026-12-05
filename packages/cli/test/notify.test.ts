import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { notifyProblems, staleHooks } from "../src/notify.ts";

const dir = mkdtempSync("/tmp/sv-notify-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("notify on silent bypass", () => {
  test("one notification per new problem, none for repeats, again when it comes back", () => {
    const file = join(dir, "n.json");
    const got: string[] = [];
    const n = (t: string, b: string) => {
      got.push(`${t} | ${b}`);
    };
    const bad = [
      { agent: "claude-code", problems: ["hooks no longer point at Sieve"] },
      { agent: "codex", problems: [] },
    ];
    expect(notifyProblems(bad, n, file)).toEqual(["claude-code: hooks no longer point at Sieve"]);
    expect(got[0]).toContain("Run: sieve setup --agents claude-code");
    expect(notifyProblems(bad, n, file)).toEqual([]); // already told
    expect(notifyProblems([{ agent: "claude-code", problems: [] }], n, file)).toEqual([]); // fixed: forgotten
    expect(notifyProblems(bad, n, file)).toHaveLength(1); // and reported again when it returns
    expect(got).toHaveLength(2);
  });

  test("a notification that could not be shown is tried again next time", () => {
    const file = join(dir, "m.json");
    const fail = () => {
      throw new Error("no notifier");
    };
    const bad = [{ agent: "cursor", problems: ["mcp entry missing"] }];
    expect(notifyProblems(bad, fail, file)).toEqual([]);
    const ok: string[] = [];
    expect(notifyProblems(bad, (_t, b) => void ok.push(b), file)).toHaveLength(1);
    expect(existsSync(file)).toBe(true);
  });

  test("hooks that went quiet are reported once, with the check to run; fresh or never-fired agents are not", () => {
    const day = 86_400_000;
    const now = 100 * day;
    const checks = [
      { agent: "claude-code", problems: [] },
      { agent: "gemini-cli", problems: [] },
      { agent: "codex", problems: [] },
      { agent: "cursor", problems: ["mcp entry missing"] },
    ];
    const seen = [
      { agent: "claude-code", lastHookAt: now - day },
      { agent: "gemini-cli", lastHookAt: now - 8 * day },
      { agent: "cursor", lastHookAt: now - 30 * day },
    ];
    const quiet = staleHooks(checks, seen, now);
    expect(quiet.map((q) => q.agent)).toEqual(["gemini-cli"]); // codex never fired, cursor has a config problem
    const file = join(dir, "q.json");
    const got: string[] = [];
    const n = (_t: string, b: string) => void got.push(b);
    expect(notifyProblems(quiet, n, file)).toHaveLength(1);
    expect(got[0]).toContain("Run: sieve doctor");
    expect(notifyProblems(quiet, n, file)).toEqual([]);
  });
});
