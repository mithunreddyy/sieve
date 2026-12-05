import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadFixtures } from "../fixtures/index.ts";
import { isErrorLine } from "../src/errors.ts";
import { LIB_PATH } from "../src/extract/util.ts";
import { cleanTerminal, runExtractors } from "../src/index.ts";

// Invariant 4 over every diagnostic fixture: an error line in the output is either in the receipt,
// or its location (file:line) is, as the grouped diagnostics receipts keep a first occurrence and
// list the other locations. Content extractors (diffs, search hits, JSON, HTML, JUnit XML) carry
// error words as data, not as failures of the command, and are left out.
const CONTENT = /^(git-|search|json|html|junit)/;
const LOCATION = /[\w./-]+\.\w+(?::\d+(?::\d+)?|\(\d+,\d+\))/;

test("every error line of a diagnostic fixture survives the receipt", () => {
  const misses: string[] = [];
  for (const f of loadFixtures()) {
    const text = cleanTerminal(readFileSync(join(import.meta.dir, "../fixtures", f.file), "utf8"));
    for (const budget of [16 * 1024, 768]) {
      const ex = runExtractors({ text, command: f.command, isError: false, budget });
      if (!ex || CONTENT.test(ex.extractor)) continue;
      for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!isErrorLine(line) || LIB_PATH.test(line) || /^panic\(/.test(line)) continue;
        if (ex.body.includes(line.slice(0, 60))) continue;
        const loc = line.match(LOCATION)?.[0];
        if (loc && ex.body.includes(loc)) continue;
        misses.push(`${f.file} @${budget} [${ex.extractor}]: ${line.slice(0, 100)}`);
      }
    }
  }
  expect(misses).toEqual([]);
});
