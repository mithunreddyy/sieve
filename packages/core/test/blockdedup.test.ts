import { describe, expect, test } from "bun:test";
import { BlockIndex, dedupRender } from "../src/blockdedup.ts";

const block = (tag: string, n = 12) =>
  Array.from(
    { length: n },
    (_, i) => `${tag} line ${i}: some realistic build output with a path src/mod${i}.ts`,
  );

describe("BlockIndex", () => {
  test("finds a shared 8-line block", () => {
    const idx = new BlockIndex();
    const a = [...block("intro", 3), ...block("shared"), ...block("tail", 2)];
    idx.add("s_a", a);
    const b = [...block("other", 4), ...block("shared"), ...block("end", 3)];
    const runs = idx.find(b);
    expect(runs).toEqual([{ from: 5, to: 16, srcId: "s_a", srcFrom: 4 }]);
  });

  test("ignores runs under 400 bytes", () => {
    const idx = new BlockIndex();
    const short = Array.from({ length: 10 }, (_, i) => `ok ${i}`);
    idx.add("s_a", short);
    expect(idx.find(short)).toEqual([]);
  });

  test("extends past the window", () => {
    const idx = new BlockIndex();
    idx.add("s_a", block("shared", 40));
    const runs = idx.find(["new first line", ...block("shared", 40)]);
    expect(runs).toEqual([{ from: 2, to: 41, srcId: "s_a", srcFrom: 1 }]);
  });

  test("blank-line windows never match", () => {
    const idx = new BlockIndex();
    const blanks = Array.from({ length: 200 }, () => "   ");
    idx.add("s_a", blanks);
    expect(idx.find(blanks)).toEqual([]);
  });

  test("one output larger than the index keeps what fits", () => {
    const idx = new BlockIndex(20);
    idx.add("s_a", block("first", 60));
    expect(idx.find(block("first", 30)).map((r) => r.srcId)).toEqual(["s_a"]);
  });
});

describe("dedupRender", () => {
  test("deterministic render", () => {
    const lines = [...block("new", 2), ...block("shared"), "last"];
    const runs = [{ from: 3, to: 14, srcId: "s_a", srcFrom: 4 }];
    const one = dedupRender(lines, runs, "s_b");
    expect(dedupRender(lines, runs, "s_b")).toBe(one);
    expect(one).toContain("new line 0");
    expect(one).toContain("last");
    expect(one).not.toContain("shared line 5");
    expect(one).toContain(
      '[lines 3–14 (12 lines): identical to lines 4–15 of s_a, shown to you earlier in this session; sieve_get {"id":"s_a","lines":"4-15"}]',
    );
    expect(one).toContain('sieve_get {"id":"s_b"}');
  });
});

describe("BlockIndex safety", () => {
  test("an error line inside a repeated block is never replaced", () => {
    const idx = new BlockIndex();
    const shared = block("grep", 20);
    shared[10] = "src/app.ts:42: throw new Error('connection refused')";
    idx.add("s_a", shared);
    const again = ["new header", ...shared, "new footer"];
    const runs = idx.find(again);
    const out = dedupRender(again, runs, "s_b");
    expect(out).toContain("throw new Error('connection refused')");
    for (const r of runs) for (let n = r.from; n <= r.to; n++) expect(again[n - 1]).not.toContain("Error");
  });

  test("a full index forgets its oldest outputs, not new ones", () => {
    const idx = new BlockIndex(40);
    idx.add("s_old", block("old", 30));
    idx.add("s_new", block("new", 30));
    expect(idx.find(block("old", 30))).toEqual([]);
    expect(idx.find(block("new", 30)).map((r) => r.srcId)).toEqual(["s_new"]);
  });
});
