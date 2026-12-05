import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Config, GlobalStore, ProjectStore } from "@sieve/core";
import {
  MIN_ARM_SESSIONS,
  PROXY_PROJECT,
  proxyArchiver,
  startProxy,
  TERSE_NOTE,
  terseArm,
  terseReport,
} from "../src/index.ts";

let home: string;
let gs: GlobalStore;
let upstream: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof startProxy>;
let seen: any[] = [];

function boot(over: Record<string, unknown> = {}) {
  proxy?.stop();
  proxy = startProxy({
    port: 0,
    config: Config.parse({ proxy: { anthropic_upstream: `http://127.0.0.1:${upstream.port}`, ...over } }),
    db: gs.db,
    archiver: proxyArchiver(new ProjectStore(PROXY_PROJECT)),
  });
}

beforeAll(() => {
  home = mkdtempSync("/tmp/sv-terse-");
  process.env.SIEVE_HOME = home;
  gs = new GlobalStore();
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      seen.push(await req.json());
      return Response.json({ type: "message", usage: { input_tokens: 10, output_tokens: 42 } });
    },
  });
});
afterAll(() => {
  proxy?.stop();
  upstream.stop(true);
  gs.close();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  seen = [];
  gs.db.run("DELETE FROM proxy_calls");
});

const post = (body: unknown) =>
  fetch(`${proxy.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "KEY" },
    body: JSON.stringify(body),
  });
/** A conversation whose first message lands in the given arm at holdout 0.5. */
function conversation(want: "terse" | "control") {
  for (let i = 0; ; i++) {
    const body = {
      model: "claude-opus-5-5",
      system: "You are a coding agent.",
      messages: [{ role: "user", content: `task ${i}` }],
    };
    if (terseArm(body, 0.5) === want) return body;
  }
}
const systemText = (b: { system: unknown }) =>
  typeof b.system === "string"
    ? b.system
    : (b.system as Array<{ text: string }>).map((x) => x.text).join("\n");

describe("terse note", () => {
  test("off by default: nothing appended, no arm recorded", async () => {
    boot();
    await post(conversation("terse"));
    expect(systemText(seen[0])).not.toContain(TERSE_NOTE);
    expect(gs.db.query("SELECT arm FROM proxy_calls").get()).toEqual({ arm: null });
  });

  test("note appended once and identical across requests", async () => {
    boot({ terse: true, terse_holdout: 0.5 });
    const first = conversation("terse");
    await post(first);
    const second = {
      ...first,
      messages: [...first.messages, { role: "assistant", content: "ok" }, { role: "user", content: "next" }],
    };
    await post(second);
    const [a, b] = seen.map(systemText);
    expect(a!.split(TERSE_NOTE).length).toBe(2);
    expect(a).toBe(b);
    // Sieve's cache mark lands after the note, so the note is inside the cached prefix.
    expect(seen[0].system.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(seen[0].system.at(-1).text).toContain(TERSE_NOTE);
  });

  test("holdout arm is stable for a conversation and gets no note", async () => {
    boot({ terse: true, terse_holdout: 0.5 });
    const first = conversation("control");
    await post(first);
    await post({
      ...first,
      messages: [...first.messages, { role: "assistant", content: "ok" }, { role: "user", content: "more" }],
    });
    for (const b of seen) expect(systemText(b)).not.toContain(TERSE_NOTE);
    const arms = gs.db.query("SELECT arm FROM proxy_calls").all() as Array<{ arm: string }>;
    expect(arms.map((r) => r.arm)).toEqual(["control", "control"]);
  });

  test("OpenAI requests are untouched and record no arm", async () => {
    boot({ terse: true, terse_holdout: 0.5, openai_upstream: `http://127.0.0.1:${upstream.port}` });
    await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer KEY" },
      body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(JSON.stringify(seen[0])).not.toContain(TERSE_NOTE);
    expect(gs.db.query("SELECT arm FROM proxy_calls").get()).toEqual({ arm: null });
  });
});

describe("terseReport", () => {
  const db = () => {
    const d = new Database(":memory:");
    d.run("CREATE TABLE proxy_calls (arm TEXT, session TEXT, status INTEGER, output_tokens INTEGER)");
    return d;
  };
  const add = (d: Database, arm: string, session: string, out: number, status = 200) =>
    d.run("INSERT INTO proxy_calls VALUES (?, ?, ?, ?)", [arm, session, status, out]);

  test("report says not enough data below 20 sessions per arm", () => {
    const d = db();
    for (let s = 0; s < MIN_ARM_SESSIONS - 1; s++) {
      add(d, "terse", `t${s}`, 100);
      add(d, "control", `c${s}`, 150);
    }
    const r = terseReport(d);
    expect(r.difference).toBeNull();
    expect(r.terse.sessions).toBe(MIN_ARM_SESSIONS - 1);
  });

  test("report CI matches a hand-computed Welch interval", () => {
    const d = db();
    // terse sessions: means 90..110 step 1 (21 sessions); control: 140..160 step 1 (21 sessions)
    for (let s = 0; s <= 20; s++) {
      add(d, "terse", `t${s}`, 90 + s);
      add(d, "terse", `t${s}`, 90 + s); // two calls per session, same mean
      add(d, "control", `c${s}`, 140 + s);
      add(d, "control", `c${s}`, 0, 500); // failed calls are ignored
    }
    const r = terseReport(d);
    expect(r.terse).toEqual({ sessions: 21, calls: 42, meanOutput: 100 });
    expect(r.control.meanOutput).toBe(150);
    // variance of 0..20 = 38.5; se = sqrt(38.5/21*2) = 1.9149; df = 40; t(0.975, 40) = 2.0211
    expect(r.difference!.mean).toBe(-50);
    expect(r.difference!.low).toBeCloseTo(-50 - 2.0211 * 1.9149, 1);
    expect(r.difference!.high).toBeCloseTo(-50 + 2.0211 * 1.9149, 1);
  });
});
