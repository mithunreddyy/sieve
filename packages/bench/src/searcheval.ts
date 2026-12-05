/**
 * Archive-search evaluation (ADR 0032): every fixture is archived and chunked into a temporary store,
 * then each case's query must return a chunk of its fixture that holds the answer. The knobs swept are
 * FTS5's per-column BM25 weights (BM25F: title against body) and the RRF constant.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ProjectStore, RRF_K, search, TITLE_WEIGHT } from "@sieve/core";

const FIX = join(import.meta.dir, "../../core/fixtures");

export interface SearchCase {
  split: "dev" | "heldout";
  query: string;
  fixture: string;
  answer: string;
}

export function loadSearchCases(): SearchCase[] {
  return JSON.parse(readFileSync(join(import.meta.dir, "../search-eval.json"), "utf8")).cases;
}

export interface SearchSetting {
  titleWeight: number;
  rrfK: number;
}

export interface SearchRow extends SearchSetting {
  split: "dev" | "heldout";
  n: number;
  hit1: number;
  hit5: number;
  mrr: number;
  misses: string[];
}

/** Every fixture listed in captured.tsv and handwritten.tsv, archived with its command as the title. */
function fixtures(): Array<{ file: string; command: string }> {
  return ["captured.tsv", "handwritten.tsv"].flatMap((m) =>
    readFileSync(join(FIX, m), "utf8")
      .split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => {
        const [file, command] = l.split("\t");
        return { file: file!, command: command! };
      }),
  );
}

export function runSearchEval(settings: SearchSetting[], splits: Array<"dev" | "heldout">): SearchRow[] {
  const home = mkdtempSync("/tmp/sv-se-");
  const prev = process.env.SIEVE_HOME;
  process.env.SIEVE_HOME = home;
  const ref = { key: "se", root: home, name: "se", worktree: home };
  const store = new ProjectStore(ref);
  try {
    const idOf = new Map<string, string>();
    for (const f of fixtures()) {
      const text = readFileSync(join(FIX, f.file), "utf8");
      const it = store.put(text, {
        sessionId: "s",
        worktree: home,
        sourceKind: "tool",
        source: f.command,
        at: 1,
      });
      idOf.set(f.file, it.id);
      for (let i = 0; i < 10_000 && !store.indexStep(it.id, 1_000_000).done; i++);
    }
    const cases = loadSearchCases();
    const rows: SearchRow[] = [];
    for (const s of settings)
      for (const split of splits) {
        const cs = cases.filter((c) => c.split === split);
        let hit1 = 0;
        let hit5 = 0;
        let mrr = 0;
        const misses: string[] = [];
        for (const c of cs) {
          const page = search(store.db, {
            query: c.query,
            scope: "project",
            worktree: home,
            now: 1,
            titleWeight: s.titleWeight,
            rrfK: s.rrfK,
          });
          const want = idOf.get(c.fixture);
          const at = page.hits.findIndex((h) => h.archiveId === want && hitHolds(store, h, c.answer));
          if (at === 0) hit1++;
          if (at >= 0 && at < 5) hit5++;
          if (at >= 0) mrr += 1 / (at + 1);
          else misses.push(c.query);
        }
        const r3 = (x: number) => Math.round(x * 1000) / 1000;
        rows.push({
          ...s,
          split,
          n: cs.length,
          hit1: r3(hit1 / cs.length),
          hit5: r3(hit5 / cs.length),
          mrr: r3(mrr / cs.length),
          misses,
        });
      }
    return rows;
  } finally {
    store.close();
    if (prev === undefined) delete process.env.SIEVE_HOME;
    else process.env.SIEVE_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
}

/** Does the returned chunk hold the answer? The chunk's text is read back from the archive. */
function hitHolds(
  store: ProjectStore,
  h: { archiveId: string; startLine: number; endLine: number },
  answer: string,
): boolean {
  return (store.get(h.archiveId, { from: h.startLine, to: h.endLine })?.text ?? "").includes(answer);
}

export const SEARCH_GRID: SearchSetting[] = [1, 2, 5, 10].flatMap((titleWeight) =>
  [20, 60].map((rrfK) => ({ titleWeight, rrfK })),
);
export const SEARCH_DEFAULT: SearchSetting = { titleWeight: TITLE_WEIGHT, rrfK: RRF_K };

export function renderSearchEval(rows: SearchRow[]): string {
  const out = [
    "| title weight | rrf k | split | n | hit@1 | hit@5 | MRR | misses |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows)
    out.push(
      `| ${r.titleWeight} | ${r.rrfK} | ${r.split} | ${r.n} | ${r.hit1} | ${r.hit5} | ${r.mrr} | ${r.misses.length} |`,
    );
  return out.join("\n");
}
