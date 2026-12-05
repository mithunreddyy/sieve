import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { SIEVE_VERSION } from "@sieve/protocol";

/** install.sh against the real release archives from `bun run package` (skipped, saying so, without them). */
const ROOT = resolve(import.meta.dir, "../../..");
const RELEASE = join(ROOT, "dist/release");
const host = `${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
const ready =
  existsSync(join(RELEASE, `sieve-${SIEVE_VERSION}-${host}.tar.gz`)) &&
  existsSync(join(RELEASE, "SHA256SUMS"));

async function run(env: Record<string, string>, ...args: string[]) {
  const p = Bun.spawn(["sh", join(ROOT, "install.sh"), ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}
const tmp = () => mkdtempSync("/tmp/sv-ins-");

describe("install.sh", () => {
  test("names the version it installs, and is one function called on the last line", async () => {
    const text = await Bun.file(join(ROOT, "install.sh")).text();
    expect(/DEFAULT_VERSION="([^"]+)"/.exec(text)?.[1]).toBe(SIEVE_VERSION);
    expect(text.trimEnd().split("\n").at(-1)).toBe('sieve_install "$@"');
    expect(text).not.toMatch(/\.(zshrc|bashrc|bash_profile|zprofile)/); // never edits a shell profile
    const runs = text.split("\n").filter((l) => /\bsetup\b/.test(l) && !/^\s*(#|echo)/.test(l));
    expect(runs).toEqual([]); // setup is printed as a next step, never run
  });

  test.skipIf(!ready)("installs a verified release, and touches nothing outside SIEVE_HOME", async () => {
    const home = tmp();
    const sh = join(home, ".sieve");
    const r = await run({ HOME: home, SIEVE_HOME: sh, SIEVE_RELEASE_BASE: `file://${RELEASE}` });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Installed`);
    expect(existsSync(join(sh, "bin", "sieve"))).toBe(true);
    expect(existsSync(join(sh, "bin", "sieve-hook"))).toBe(true);
    expect(readdirSync(join(sh, "bin")).sort()).toEqual(["sieve", "sieve-hook"]); // the staging folder is gone
    expect(readdirSync(home)).toEqual([".sieve"]); // no shell profile, no agent config
    expect(r.out).toContain("setup --dry-run");
  });

  test.skipIf(!ready)("a tampered archive installs nothing", async () => {
    const dir = tmp();
    for (const f of ["SHA256SUMS", `sieve-${SIEVE_VERSION}-${host}.tar.gz`])
      copyFileSync(join(RELEASE, f), join(dir, f));
    appendFileSync(join(dir, `sieve-${SIEVE_VERSION}-${host}.tar.gz`), "tamper");
    const home = tmp();
    const r = await run({
      HOME: home,
      SIEVE_HOME: join(home, ".sieve"),
      SIEVE_RELEASE_BASE: `file://${dir}`,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("checksum mismatch");
    expect(existsSync(join(home, ".sieve", "bin", "sieve"))).toBe(false);
    expect(readdirSync(join(home, ".sieve", "bin"))).toEqual([]); // staging cleaned up too
  });

  test.skipIf(!ready)("a SHA256SUMS without the archive installs nothing", async () => {
    const dir = tmp();
    copyFileSync(
      join(RELEASE, `sieve-${SIEVE_VERSION}-${host}.tar.gz`),
      join(dir, `sieve-${SIEVE_VERSION}-${host}.tar.gz`),
    );
    writeFileSync(join(dir, "SHA256SUMS"), "0000  something-else.tar.gz\n");
    const home = tmp();
    const r = await run({
      HOME: home,
      SIEVE_HOME: join(home, ".sieve"),
      SIEVE_RELEASE_BASE: `file://${dir}`,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("no line for");
  });

  test("an unsupported platform is refused before anything is downloaded", async () => {
    const bin = tmp();
    writeFileSync(join(bin, "uname"), '#!/bin/sh\n[ "$1" = "-s" ] && echo FreeBSD || echo riscv64\n');
    chmodSync(join(bin, "uname"), 0o755);
    const home = tmp();
    const r = await run({
      HOME: home,
      SIEVE_HOME: join(home, ".sieve"),
      PATH: `${bin}:${process.env.PATH}`,
      SIEVE_RELEASE_BASE: "file:///nonexistent",
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("no release for FreeBSD riscv64");
    expect(existsSync(join(home, ".sieve"))).toBe(false);
  });

  test("a version that is not a version is refused", async () => {
    const home = tmp();
    const r = await run({ HOME: home, SIEVE_HOME: join(home, ".sieve") }, "--version", "latest");
    expect(r.code).toBe(2);
    expect(r.err).toContain("must look like 0.1.0");
  });
});
