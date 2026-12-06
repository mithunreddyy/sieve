import { readFileSync } from "node:fs";
import { renderCalibration } from "@sieve/core";
import { AGENTS, runAgentE2E } from "./agent-e2e.ts";
import { runCalibrationBench } from "./calibrate.ts";
import { runCompressBench } from "./compress.ts";
import { runLatency } from "./latency.ts";
import { renderLineEval } from "./lines.ts";
import { renderLongReplay, runLongReplay } from "./long_replay.ts";
import { loadRecords, renderMatrix } from "./matrix.ts";
import { analysePaired, renderPaired } from "./paired.ts";
import { renderProbeReport, runSearchProbes } from "./probes.ts";
import { runReadBench } from "./reads.ts";
import { type ReplayRow, runFixtureReplay, runSyntheticReplay } from "./replay.ts";
import { runRerankEval } from "./rerank.ts";
import { renderSearchEval, runSearchEval, SEARCH_GRID } from "./searcheval.ts";
import { renderBenchSuiteMarkdown, runBenchSuite } from "./suite.ts";
import { renderTrainingReport, runTrainingLoop } from "./tune.ts";

const which = process.argv[2] ?? "all";
let failed = false;

function table(rows: ReplayRow[], withSource: boolean) {
  console.log(
    `| output |${withSource ? " source |" : ""} extractor | output tokens | Claude Code alone | with Sieve | saved vs Claude Code | facts kept (alone / Sieve) |`,
  );
  console.log(`|---|${withSource ? "---|" : ""}---|---:|---:|---:|---:|---|`);
  for (const r of rows) {
    const facts = `${r.baselineFactsKept ? "yes" : "no"} / ${r.factsKept ? "yes" : `**no**: missing ${r.missing.map((m) => `\`${m}\``).join(", ")}`}`;
    const saved = Math.round((1 - r.tokensSeen / r.baselineTokens) * 100);
    console.log(
      `| ${r.task} |${withSource ? ` ${r.source} |` : ""} ${r.extractor}${r.previewed ? " (2 KB preview)" : ""} | ${r.tokensIn} | ${r.baselineTokens} | ${r.tokensSeen} | ${saved}% | ${facts} |`,
    );
  }
  const base = rows.reduce((n, r) => n + r.baselineTokens, 0);
  const tout = rows.reduce((n, r) => n + r.tokensSeen, 0);
  const lost = rows.filter((r) => !r.factsKept).length;
  const lostAlone = rows.filter((r) => !r.baselineFactsKept).length;
  // Fails the gate: a fact Sieve's view loses that Claude Code alone would have shown.
  const worse = rows.filter((r) => !r.factsKept && r.baselineFactsKept).length;
  console.log(
    `\nTotal against what Claude Code alone shows: ${base} → ${tout} tokens (${Math.round((1 - tout / base) * 100)}% fewer). Facts lost: ${lostAlone} of ${rows.length} with Claude Code alone, ${lost} with Sieve; ${worse} where Sieve loses a fact Claude Code alone would have shown.\n`,
  );
  return worse;
}

if (which === "paired") {
  const file = process.argv[3];
  if (!file) {
    console.error("usage: bun run bench paired <results.json>   (see docs/bench-protocol.md)");
    process.exit(2);
  }
  console.log(renderPaired(analysePaired(JSON.parse(readFileSync(file, "utf8")))));
  process.exit(0);
}
if (which === "lines") {
  // Held-out cases run only with --heldout: once per change, after the choice is made on dev (ADR 0031).
  const splits: Array<"dev" | "heldout"> = process.argv.includes("--heldout") ? ["dev", "heldout"] : ["dev"];
  console.log(`## Line ranking: answer line for each query (lines-eval.json; ${splits.join(" + ")})`);
  console.log(renderLineEval(splits));
  process.exit(0);
}

if (which === "search") {
  // Held-out only with --heldout, after a setting is chosen on dev (ADR 0032).
  const splits: Array<"dev" | "heldout"> = process.argv.includes("--heldout") ? ["dev", "heldout"] : ["dev"];
  console.log(`## Archive search: answer chunk per query (search-eval.json; ${splits.join(" + ")})`);
  console.log(renderSearchEval(runSearchEval(SEARCH_GRID, splits)));
  process.exit(0);
}

if (which === "rerank") {
  console.log(JSON.stringify(runRerankEval(), null, 2));
  process.exit(0);
}

if (which === "replay" || which === "all") {
  console.log(
    "## Replay: real tool output through the hook-path fold (receipt included; tokens: o200k_base)\n",
  );
  console.log(
    "Facts are checked in what the agent sees. A row that saves tokens but loses a fact is a loss.\n",
  );
  // Release gate: any lost fact on real output fails the run (prompt.md §13).
  if (table(runFixtureReplay(), true) > 0) failed = true;
  console.log("## Replay: the five slice-1 synthetic tasks (for comparison across slices)\n");
  table(runSyntheticReplay(), false);
}

if (which === "reads" || which === "all") {
  console.log("## Smart reads: first full read of large real source files (installed dependencies)\n");
  console.log(
    'The intent names a top-level symbol from the middle of the file; "found" means its lines are in the outline reply.\n',
  );
  console.log("| file | tokens | outline reply | saved | symbols | asked for | found |");
  console.log("|---|---:|---:|---:|---:|---|---|");
  const rows = await runReadBench();
  for (const r of rows)
    console.log(
      `| ${r.file} | ${r.tokens} | ${r.outlineTokens} | ${r.savedPct}% | ${r.symbols} | ${r.target} | ${r.found ? "yes" : "**no**"} |`,
    );
  const t = rows.reduce((n, r) => n + r.tokens, 0);
  const o = rows.reduce((n, r) => n + r.outlineTokens, 0);
  console.log(
    `\nTotal: ${t} → ${o} tokens on first read (${Math.round((1 - o / t) * 100)}% fewer); found ${rows.filter((r) => r.found).length} of ${rows.length}. An agent that needs the whole file reads again and pays the full cost plus the outline.\n`,
  );
}

if (which === "calibrate") {
  const { report, passed } = runCalibrationBench();
  console.log(`${renderCalibration(report)}\n`);
  if (!passed) failed = true;
}

if (which === "compress" || which === "all") {
  console.log("## Compression across 5 context surfaces (tokens: o200k_base)\n");
  console.log("| surface | scenario | in tokens | out tokens | saved | facts | ms | note |");
  console.log("|---|---|---:|---:|---:|---|---:|---|");
  const c = runCompressBench();
  for (const r of c.rows) {
    const facts = r.factsKept ? "yes" : `**no**: ${r.missing.join(", ")}`;
    console.log(
      `| ${r.surface} | ${r.name} | ${r.tokensIn} | ${r.tokensOut} | ${r.savedPct}% | ${facts} | ${r.ms} | ${r.note ?? ""} |`,
    );
  }
  console.log(
    `\nTotal across 5 surfaces: ${c.totalIn} → ${c.totalOut} tokens (${c.totalSavedPct}% fewer).\n`,
  );
  if (!c.passed) failed = true;
}

if (which === "latency" || which === "all") {
  console.log("## Hook latency, end to end (exec → stdout), this machine\n");
  console.log("| case | n | replied | p50 ms | p99 ms | max ms |");
  console.log("|---|---:|---:|---:|---:|---:|");
  const rows = await runLatency(Number(process.env.BENCH_N ?? 300));
  for (const r of rows) console.log(`| ${r.case} | ${r.n} | ${r.replied} | ${r.p50} | ${r.p99} | ${r.max} |`);
  const warm = rows.filter((r) => r.case.startsWith("go shim, warm"));
  const large = rows.filter((r) => r.case.startsWith("go shim, large"));
  const noReply =
    warm.some((r) => r.case.includes("PostToolUse 60 KB") && r.replied === 0) ||
    large.some((r) => r.replied === 0);
  if (warm.some((r) => r.p99 > 30) || large.some((r) => r.p99 > 200) || noReply) failed = true;
  console.log(
    `\nRelease gate (warm go shim p99 ≤ 30 ms; large results kept in a file p99 ≤ 200 ms, under the 250 ms hook timeout; daemon replied): ${failed ? "FAIL" : "pass"}`,
  );
}

// Output piped into a reader that stops early (`| head`, `| tail`) must end the run quietly,
// not as an unhandled EPIPE stack trace.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});

if (which === "matrix") {
  // bun run bench matrix : write docs/support-matrix.md from the adapters and docs/e2e/*.json
  const text = renderMatrix(loadRecords("docs/e2e"));
  await Bun.write("docs/support-matrix.md", text);
  console.log(text);
}

if (which === "agent-e2e") {
  // bun run bench agent-e2e <agent|all> [--run] : the real-agent check (spends one model call per agent with --run)
  const want = process.argv[3] ?? "all";
  const run = process.argv.includes("--run");
  const chosen = AGENTS.filter((a) => want === "all" || a.agent === want);
  if (!chosen.length) {
    console.error(`unknown agent ${want}; known: ${AGENTS.map((a) => a.agent).join(", ")}`);
    process.exit(2);
  }
  for (const a of chosen) {
    const r = await runAgentE2E(a, { run, record: run ? "docs/e2e" : undefined });
    if (r && !r.passed) failed = true;
  }
}

if (which === "sessions") {
  const r = await runLongReplay();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.passed ? 0 : 1);
  }
  console.log(renderLongReplay(r));
  if (!r.passed) failed = true;
}

if (which === "train") {
  const outIdx = process.argv.indexOf("--out");
  const outJson = outIdx !== -1 ? process.argv[outIdx + 1] : undefined;
  const r = await runTrainingLoop({ ...(outJson ? { outJson } : {}) });
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.passed ? 0 : 1);
  }
  if (process.argv.includes("--toml")) {
    console.log(renderTrainingReport(r, { tomlOnly: true }));
    process.exit(r.passed ? 0 : 1);
  }
  console.log(renderTrainingReport(r));
  if (!r.passed) failed = true;
}

if (which === "suite") {
  const args = process.argv.slice(3);
  const runsIdx = args.indexOf("--runs");
  const runs = runsIdx !== -1 ? Number(args[runsIdx + 1] ?? 3) : 3;
  const write = args.includes("--write");
  const json = args.includes("--json");
  const skip = new Set(runsIdx !== -1 ? [args[runsIdx + 1]] : []);
  const filter = args.find((a) => !a.startsWith("--") && !skip.has(a));
  const r = await runBenchSuite({ runs, ...(filter ? { filter } : {}), write });
  if (json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log(renderBenchSuiteMarkdown(r));
  }
  if (r.errors > 0) failed = true;
}

if (which === "probes") {
  const r = await runSearchProbes();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log(renderProbeReport(r));
  }
  if (!r.passed) failed = true;
}

console.log(failed ? "\nBench gate: FAIL" : "\nBench gate: pass");
process.exit(failed ? 1 : 0);
