import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applySetup, canonical } from "@sieve/adapter-kit";
import { gooseSetup } from "../src/index.ts";

const home = () => mkdtempSync("/tmp/sv-gs-");
const o = (h: string) => ({
  home: h,
  shimPath: "/x/sieve-hook",
  sievePath: "/bin/sh",
  backupRoot: join(h, "bk"),
});
const cfg = (h: string, text: string) => {
  mkdirSync(join(h, ".config", "goose"), { recursive: true });
  const f = join(h, ".config", "goose", "config.yaml");
  writeFileSync(f, text);
  return f;
};
const yaml = (t: string) => Bun.YAML.parse(t) as Record<string, any>;

const USER = `# my goose config
GOOSE_TELEMETRY_ENABLED: false
extensions:
  # the developer tools
  developer:
    enabled: true
    type: builtin
    name: developer
  todo:
    enabled: false
    type: platform
    name: todo
active_provider: ollama   # local only
providers:
  ollama:
    host: "http://localhost:11434"
`;

describe("goose setup", () => {
  test("inserts one marked block; every other key and every comment survives", () => {
    const h = home();
    const f = cfg(h, USER);
    const [c] = gooseSetup.plan(o(h));
    expect(c!.after).toContain("# the developer tools");
    expect(c!.after).toContain("active_provider: ollama   # local only");
    const got = yaml(c!.after);
    const want = yaml(USER);
    want.extensions.sieve = got.extensions.sieve;
    expect(canonical(got)).toBe(canonical(want));
    expect(got.extensions.sieve).toMatchObject({
      enabled: true,
      type: "stdio",
      cmd: "/bin/sh",
      args: ["mcp"],
    });
    writeFileSync(f, c!.after);
    expect(gooseSetup.plan(o(h))).toEqual([]); // twice changes nothing
    expect(gooseSetup.verify(o(h))).toEqual([]);
    const rm = gooseSetup.plan(o(h), true)[0]!;
    expect(rm.after).toBe(USER); // byte-identical to what the user had
  });

  test("a file with no extensions key gets one appended, and removal restores it exactly", () => {
    const h = home();
    const f = cfg(h, "GOOSE_TELEMETRY_ENABLED: false\n");
    const [c] = gooseSetup.plan(o(h));
    expect(yaml(c!.after).extensions.sieve.name).toBe("sieve");
    writeFileSync(f, c!.after);
    expect(gooseSetup.plan(o(h), true)[0]!.after).toBe("GOOSE_TELEMETRY_ENABLED: false\n");
  });

  test("a missing file is created; removing from a missing file does nothing", () => {
    const h = home();
    expect(gooseSetup.plan(o(h), true)).toEqual([]);
    const [c] = gooseSetup.plan(o(h));
    expect(c!.before).toBeNull();
    expect(yaml(c!.after).extensions.sieve.cmd).toBe("/bin/sh");
  });

  test("a different indent, CRLF line endings and a second run are kept", () => {
    const h = home();
    const text = "extensions:\r\n    developer:\r\n        enabled: true\r\n";
    const f = cfg(h, text);
    const [c] = gooseSetup.plan(o(h));
    expect(c!.after).toContain("\r\n    # >>> sieve");
    expect(c!.after.replaceAll("\r\n", "")).not.toContain("\n");
    writeFileSync(f, c!.after);
    expect(gooseSetup.plan(o(h), true)[0]!.after).toBe(text);
  });

  test("refuses, with the block to merge, what a text edit cannot do safely", () => {
    const inline = home();
    cfg(inline, "extensions: {}\n");
    expect(() => gooseSetup.plan(o(inline))).toThrow(/inline[\s\S]*extensions:\n {2}sieve:/);
    const own = home();
    cfg(own, "extensions:\n  sieve:\n    enabled: true\n    type: stdio\n    cmd: mine\n");
    expect(() => gooseSetup.plan(o(own))).toThrow(/did not add it/);
    expect(() => gooseSetup.plan(o(own), true)).toThrow(/by hand/);
    const bad = home();
    cfg(bad, "extensions: [unclosed\n");
    expect(() => gooseSetup.plan(o(bad))).toThrow(/does not parse/);
  });

  test("applySetup backs the file up, verifies, and restores", () => {
    const h = home();
    const f = cfg(h, USER);
    const r = applySetup(gooseSetup, o(h));
    expect(r.verified).toBe(true);
    expect(readFileSync(f, "utf8")).toContain("sieve:");
    applySetup(gooseSetup, o(h), true);
    expect(readFileSync(f, "utf8")).toBe(USER);
  });

  test("verify names a missing, disabled or unfindable entry", () => {
    const h = home();
    cfg(h, USER);
    expect(gooseSetup.verify(o(h))[0]).toContain("not registered");
    const f = cfg(h, `${USER}`);
    writeFileSync(
      f,
      gooseSetup
        .plan(o(h))[0]!
        .after.replace("enabled: true\n    type: stdio", "enabled: false\n    type: stdio"),
    );
    expect(gooseSetup.verify(o(h))[0]).toContain("disabled");
  });
});
