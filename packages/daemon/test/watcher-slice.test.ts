import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OutlineClient, ProjectStore, resolveProject } from "@sieve/core";
import type { BackgroundQueue } from "../src/queue.ts";
import { ProjectWatcher, SLICE_MS } from "../src/watcher.ts";
import { freshHome } from "./helpers.ts";

let env: ReturnType<typeof freshHome>;
beforeAll(() => {
  env = freshHome();
});
afterAll(() => env.cleanup());

// ADR 0030: a watcher task over many large files must not hold the thread hooks run on.
test("a watcher update over 25 large files runs in short slices and still indexes every file", async () => {
  const repo = join(env.home, "repo");
  mkdirSync(repo, { recursive: true });
  const names = Array.from({ length: 25 }, (_, i) => `out-${i}.txt`);
  for (const [i, n] of names.entries())
    writeFileSync(
      join(repo, n),
      Array.from({ length: 1400 }, (_, k) => `PASS case ${k} file ${i} lorem ipsum dolor`).join("\n"),
    );
  const ref = resolveProject(repo);
  const store = new ProjectStore(ref, undefined, { manualCheckpoint: true });
  const outliner = new OutlineClient();
  // A queue that only records, so each task can be timed on its own.
  const tasks: Array<() => void | Promise<void>> = [];
  const queue = {
    add: (_: string, run: () => void | Promise<void>) => tasks.push(run),
  } as unknown as BackgroundQueue;
  const w = new ProjectWatcher(ref, store, queue, 10_000, outliner);

  const slices: number[] = [];
  let t0 = performance.now();
  await w.update(names);
  slices.push(performance.now() - t0);
  while (tasks.length) {
    const run = tasks.shift()!;
    t0 = performance.now();
    await run();
    slices.push(performance.now() - t0);
  }

  expect(slices.length).toBeGreaterThan(1);
  // A slice stops after the first file past SLICE_MS: one file can overrun it, never many.
  // (Before ADR 0030 this was one task of about 490 ms.)
  for (const ms of slices.slice(1)) expect(ms).toBeLessThan(SLICE_MS + 60);
  expect(store.knownPaths(ref.worktree).size).toBe(25);
  outliner.close();
  store.close();
});

test("sliced watcher yields immediately when a hook is in flight", async () => {
  const repo = join(env.home, "repo-yield");
  mkdirSync(repo, { recursive: true });
  const names = Array.from({ length: 10 }, (_, i) => `y-${i}.txt`);
  for (const n of names) writeFileSync(join(repo, n), `line\n`.repeat(10));
  const ref = resolveProject(repo);
  const store = new ProjectStore(ref, undefined, { manualCheckpoint: true });
  const outliner = new OutlineClient();
  const tasks: Array<() => void | Promise<void>> = [];
  const queue = {
    busy: { hook: 1, tool: 0 },
    add: (_: string, run: () => void | Promise<void>) => tasks.push(run),
  } as unknown as BackgroundQueue;
  const w = new ProjectWatcher(ref, store, queue, 10_000, outliner);

  expect(SLICE_MS).toBeLessThanOrEqual(8);
  await w.update(names);
  expect(tasks.length).toBe(1);
  expect(store.knownPaths(ref.worktree).size).toBe(1);

  queue.busy.hook = 0;
  while (tasks.length) await tasks.shift()!();
  expect(store.knownPaths(ref.worktree).size).toBe(10);
  outliner.close();
  store.close();
});
