import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  archiveId,
  BM25_B,
  BM25_K1,
  bm25Lines,
  type CalibrationReport,
  CLAUDE_CODE_CUT_BYTES,
  calibrateExtractorPolicies,
  cleanPrompt,
  cleanTerminal,
  countLines,
  countTokens,
  decideFold,
  type FoldObservation,
  lineTerms,
  PREVIEW_WINDOW,
  previewNote,
  RRF_K,
  TITLE_WEIGHT,
  TOKENIZER,
  upsertExtractBudgetScalesToml,
} from "@sieve/core";
import { loadFixtures, NEEDLES, OUTPUT_HAS, readFixture } from "../../core/fixtures/index.ts";
import { type Metrics, runLineEval } from "./lines.ts";
import { type LongReplayReport, runLongReplay } from "./long_replay.ts";
import { runSearchEval, type SearchRow, type SearchSetting } from "./searcheval.ts";
import { replayTasks } from "./tasks.ts";

const MATCH_STOP = new Set(
  "the a an and or of to in on at for with by from is are was were be been it its this that these those what which who whom whose why how when where does do did can could should would will shall may might me my our your you we they them their only reply return give tell show find please just exactly about there here into than then also".split(
    " ",
  ),
);

export interface LineParamSetting {
  b: number;
  k1: number;
  maxDfShare: number;
  splitIdentifiers: boolean;
}

export interface ConformalSetting {
  targetAlpha: number;
  extraTurnTokens: number;
}

export interface SyntheticEvalOutput {
  id: string;
  split: "dev" | "heldout";
  text: string;
  command?: string;
  intent?: string;
  needles: string[];
}

export interface TrajectoryFoldResult {
  id: string;
  extractor: string;
  tokensIn: number;
  tokensOut: number;
  savedPct: number;
  factsKept: boolean;
  missing: string[];
}

export interface TrainingReport {
  train: {
    lineParams: LineParamSetting;
    devLines: Metrics;
    devLinesCandidatesTested: number;
    searchParams: SearchSetting;
    devSearch: SearchRow;
    devSearchCandidatesTested: number;
    conformalParams: ConformalSetting;
    calibration: CalibrationReport;
    budgetScales: Record<string, number>;
    devFoldChecks: number;
    devFactLosses: number;
  };
  heldout: {
    heldoutLines: Metrics;
    heldoutLinesBaseline: Metrics;
    heldoutSearch: SearchRow;
    heldoutSearchBaseline: SearchRow;
    syntheticTrajectories: TrajectoryFoldResult[];
    longSessions: LongReplayReport | null;
    factLosses: number;
    passed: boolean;
    failures: string[];
  };
  toml: string;
  passed: boolean;
}

function makeLineScorer(p: LineParamSetting) {
  return (lines: string[], query: string) => {
    const terms = lineTerms(cleanPrompt(query), p.splitIdentifiers).filter(
      (t) => !MATCH_STOP.has(t) && (t.length >= 3 || /^\d+$/.test(t)),
    );
    return bm25Lines(lines, [...new Set(terms)], {
      b: p.b,
      k1: p.k1,
      maxDfShare: p.maxDfShare,
      splitIdentifiers: p.splitIdentifiers,
    });
  };
}

function lineCloseness(p: LineParamSetting): number {
  return (
    Math.abs(p.b - BM25_B) +
    Math.abs(p.k1 - BM25_K1) +
    Math.abs(p.maxDfShare - 0.2) +
    (p.splitIdentifiers ? 0 : 0.1)
  );
}

function searchCloseness(s: SearchSetting): number {
  return Math.abs(s.titleWeight - TITLE_WEIGHT) + Math.abs(s.rrfK - RRF_K) * 0.01;
}

function evalFoldOutput(
  id: string,
  text: string,
  needles: string[],
  opts: { command?: string; intent?: string; budgetScales?: Record<string, number> } = {},
): TrajectoryFoldResult {
  const tokensIn = countTokens(text);
  const bytes = Buffer.byteLength(text, "utf8");
  const item = {
    id: archiveId(text),
    bytes,
    tokens: tokensIn,
    tokenizer: TOKENIZER,
    lines: countLines(text),
    isNew: true,
  };
  const previewed = bytes > CLAUDE_CODE_CUT_BYTES;
  const d = decideFold(
    {
      text,
      isError: false,
      ...(opts.command ? { command: opts.command } : {}),
      ...(opts.intent ? { intent: opts.intent } : {}),
      ...(opts.budgetScales && Object.keys(opts.budgetScales).length
        ? { budgetScales: opts.budgetScales }
        : {}),
      ...(previewed ? { compact: true, preface: previewNote(item.id, CLAUDE_CODE_CUT_BYTES) } : {}),
    },
    item,
  );
  const shown = d.kind === "replace" ? d.text : text;
  const seen = previewed ? Buffer.from(shown, "utf8").subarray(0, PREVIEW_WINDOW).toString("utf8") : shown;
  const visible = cleanTerminal(seen);
  const missing = needles.filter((n) => !visible.includes(n));
  return {
    id,
    extractor: d.kind === "replace" ? d.extractor : "pass",
    tokensIn,
    tokensOut: countTokens(seen),
    savedPct: tokensIn > 0 ? Math.round((1 - countTokens(seen) / tokensIn) * 100) : 0,
    factsKept: missing.length === 0,
    missing,
  };
}

/** Deterministic synthetic trajectories split strictly into dev vs heldout. */
function syntheticOutputs(): SyntheticEvalOutput[] {
  const devProse = Array.from({ length: 30 }, (_, i) =>
    i === 19
      ? "## SLA Rule\nWhen HTTP 503 repeats 3 times, cooldown_ms=15000 and alert sre-primary."
      : `## Readiness Note ${i}\nAll cluster nodes report standard health metrics and certificate timers (${i}).`,
  ).join("\n\n");

  const heldJson = JSON.stringify(
    Array.from({ length: 320 }, (_, i) => ({
      id: `job_${i}`,
      svc: i === 204 ? "settlement-clearing-v2" : `worker-${i % 5}`,
      status: i === 204 ? "failed" : "ok",
      latency_ms: i === 111 ? 19400 : 14 + (i % 6),
      ...(i === 280 ? { schema_anomaly: "ERR_HELD_KCENTER" } : {}),
    })),
    null,
    2,
  );

  const heldCsv = [
    "ts,shard,status,p99_ms,note",
    ...Array.from({ length: 240 }, (_, i) =>
      i === 173
        ? "2026-12-05T15:02:11Z,shard-22,503,18900,FATAL quorum_loss_v4"
        : `2026-12-05T15:00:${String(i % 60).padStart(2, "0")}Z,shard-${i % 8},200,${15 + (i % 5)},healthy`,
    ),
  ].join("\n");

  const heldProse = Array.from({ length: 50 }, (_, i) =>
    i === 28
      ? "## DR Constraint\nMaximum RPO_MAX_SECONDS = 45 with FAILOVER_QUORUM_MIN = 3."
      : `## Appendix ${i}\nStandard compliance checklist for staging environment readiness probe ${i} with mTLS certificate verification and regional health check timers.`,
  ).join("\n\n");

  const heldTests = [
    ...Array.from({ length: 220 }, (_, i) => `PASS tests/held/spec_${i}.test.ts ok (${(i % 7) + 2} ms)`),
    "FAIL tests/held/quorum.test.ts > enforces quorum >= 3",
    "AssertionError: expected 1 to be 3 (ERR_HELD_QUORUM)",
    "Test Files  1 failed | 220 passed (221)",
  ].join("\n");

  return [
    {
      id: "dev-rag-prose",
      split: "dev",
      text: devProse,
      intent: "cooldown_ms 503",
      needles: ["cooldown_ms=15000", "sre-primary"],
    },
    {
      id: "held-json-telemetry",
      split: "heldout",
      text: heldJson,
      intent: "settlement-clearing-v2",
      needles: ["settlement-clearing-v2", "19400", "ERR_HELD_KCENTER"],
    },
    {
      id: "held-csv-metrics",
      split: "heldout",
      text: heldCsv,
      intent: "shard-22 p99_ms",
      needles: ["ts,shard,status", "FATAL quorum_loss_v4", "18900"],
    },
    {
      id: "held-rag-prose",
      split: "heldout",
      text: heldProse,
      intent: "RPO_MAX_SECONDS FAILOVER_QUORUM_MIN",
      needles: ["RPO_MAX_SECONDS = 45", "FAILOVER_QUORUM_MIN = 3"],
    },
    {
      id: "held-test-suite",
      split: "heldout",
      text: heldTests,
      command: "npx vitest run",
      intent: "quorum failure",
      needles: ["ERR_HELD_QUORUM", "1 failed | 220 passed"],
    },
  ];
}

function collectDevObservations(): {
  observations: FoldObservation[];
  factLosses: number;
  items: Array<{ id: string; text: string; command?: string; intent?: string; needles: string[] }>;
} {
  const items: Array<{ id: string; text: string; command?: string; intent?: string; needles: string[] }> = [];
  for (const f of loadFixtures()) {
    items.push({
      id: `fixture:${f.file}`,
      text: readFixture(f.file),
      command: f.command,
      needles: [...(NEEDLES[f.file] ?? []), ...(OUTPUT_HAS[f.file] ?? [])],
    });
  }
  for (const t of replayTasks()) {
    items.push({
      id: `replay:${t.id}`,
      text: t.output,
      command: t.command,
      intent: t.intent,
      needles: t.needles,
    });
  }
  for (const s of syntheticOutputs().filter((x) => x.split === "dev")) {
    items.push({
      id: s.id,
      text: s.text,
      ...(s.command ? { command: s.command } : {}),
      ...(s.intent ? { intent: s.intent } : {}),
      needles: s.needles,
    });
  }

  const observations: FoldObservation[] = [];
  let factLosses = 0;
  for (const it of items) {
    const res = evalFoldOutput(it.id, it.text, it.needles, {
      ...(it.command ? { command: it.command } : {}),
      ...(it.intent ? { intent: it.intent } : {}),
    });
    const expanded = !res.factsKept;
    if (expanded) factLosses++;
    observations.push({
      extractor: res.extractor,
      tokensIn: res.tokensIn,
      tokensOut: res.tokensOut,
      expanded,
    });
  }
  return { observations, factLosses, items };
}

/**
 * Automated leak-free parameter training & conformal auto-calibration loop:
 * 1. Sweeps `(b, k1, maxDfShare)` on `lines-eval.json` `dev` only.
 * 2. Sweeps `(titleWeight, rrfK)` on `search-eval.json` `dev` only.
 * 3. Sweeps `(targetAlpha, extraTurnTokens)` & per-extractor `budgetScales` on `dev`/replay outputs only.
 * 4. Validates locked parameters ONCE on `heldout` lines, `heldout` search, synthetic heldout trajectories,
 *    and held-out daemon-backed long sessions (`etl_pipeline_debug`, `runbook_rag_audit`) ensuring 0 fact losses.
 */
export async function runTrainingLoop(
  opts: { outJson?: string; runDaemonHeldout?: boolean } = {},
): Promise<TrainingReport> {
  // 1. Line ranking sweep on dev split ONLY
  const lineGrid: LineParamSetting[] = [];
  for (const b of [0.3, 0.5, 0.75, 0.9]) {
    for (const k1 of [0.8, 1.2, 1.6]) {
      for (const maxDfShare of [0.05, 0.1, 0.2, 0.5, 1.0]) {
        lineGrid.push({ b, k1, maxDfShare, splitIdentifiers: true });
      }
    }
  }
  let bestLine = lineGrid[0]!;
  let bestLineMetrics: Metrics = { n: 0, hit1: 0, hit5: 0, mrr: 0 };
  for (const p of lineGrid) {
    const r = runLineEval(makeLineScorer(p), ["dev"]).dev!;
    const better =
      r.mrr > bestLineMetrics.mrr ||
      (r.mrr === bestLineMetrics.mrr && r.hit1 > bestLineMetrics.hit1) ||
      (r.mrr === bestLineMetrics.mrr && r.hit1 === bestLineMetrics.hit1 && r.hit5 > bestLineMetrics.hit5) ||
      (r.mrr === bestLineMetrics.mrr &&
        r.hit1 === bestLineMetrics.hit1 &&
        r.hit5 === bestLineMetrics.hit5 &&
        lineCloseness(p) < lineCloseness(bestLine));
    if (better) {
      bestLine = p;
      bestLineMetrics = r;
    }
  }

  // 2. Search sweep on dev split ONLY
  const searchGrid: SearchSetting[] = [1, 2, 5, 10].flatMap((titleWeight) =>
    [20, 40, 60].map((rrfK) => ({ titleWeight, rrfK })),
  );
  const devSearchRows = runSearchEval(searchGrid, ["dev"]);
  let bestSearchRow = devSearchRows[0]!;
  for (const r of devSearchRows) {
    const better =
      r.mrr > bestSearchRow.mrr ||
      (r.mrr === bestSearchRow.mrr && r.hit1 > bestSearchRow.hit1) ||
      (r.mrr === bestSearchRow.mrr && r.hit1 === bestSearchRow.hit1 && r.hit5 > bestSearchRow.hit5) ||
      (r.mrr === bestSearchRow.mrr &&
        r.hit1 === bestSearchRow.hit1 &&
        r.hit5 === bestSearchRow.hit5 &&
        searchCloseness(r) < searchCloseness(bestSearchRow));
    if (better) bestSearchRow = r;
  }
  const bestSearch: SearchSetting = { titleWeight: bestSearchRow.titleWeight, rrfK: bestSearchRow.rrfK };

  // 3. Conformal calibration & budget_scales sweep on dev outputs ONLY
  const devObs = collectDevObservations();
  const conformalGrid: ConformalSetting[] = [0.1, 0.15, 0.2].flatMap((targetAlpha) =>
    [1500, 2200, 3000].map((extraTurnTokens) => ({ targetAlpha, extraTurnTokens })),
  );
  let bestConformal: ConformalSetting = { targetAlpha: 0.15, extraTurnTokens: 2200 };
  let bestCal = calibrateExtractorPolicies(devObs.observations, bestConformal);
  for (const cp of conformalGrid) {
    const cal = calibrateExtractorPolicies(devObs.observations, cp);
    if (
      cal.netTrajectorySavings > bestCal.netTrajectorySavings ||
      (cal.netTrajectorySavings === bestCal.netTrajectorySavings &&
        Math.abs(cp.targetAlpha - 0.15) + Math.abs(cp.extraTurnTokens - 2200) * 0.0001 <
          Math.abs(bestConformal.targetAlpha - 0.15) +
            Math.abs(bestConformal.extraTurnTokens - 2200) * 0.0001)
    ) {
      bestConformal = cp;
      bestCal = cal;
    }
  }

  // Build optimal [extract.budget_scales] from conformal policies + dev safety checks
  const budgetScales: Record<string, number> = {};
  for (const pol of bestCal.policies) {
    if (pol.recommendedBudgetScale !== 1) {
      budgetScales[pol.extractor] = Math.min(3, Math.max(0.5, pol.recommendedBudgetScale));
    }
  }
  // Ensure needle-heavy prose/logs retain conformal safety margin without shrinking error/test extractors
  if (budgetScales.prose === undefined) budgetScales.prose = 1.5;
  if (budgetScales.logs === undefined) budgetScales.logs = 1.25;

  const devLossesAfter = devObs.items.filter(
    (it) =>
      !evalFoldOutput(it.id, it.text, it.needles, {
        command: it.command,
        intent: it.intent,
        budgetScales,
      }).factsKept,
  ).length;

  // 4. Strict single-shot held-out validation
  const defaultLine: LineParamSetting = {
    b: BM25_B,
    k1: BM25_K1,
    maxDfShare: 0.2,
    splitIdentifiers: true,
  };
  const heldoutLines = runLineEval(makeLineScorer(bestLine), ["heldout"]).heldout!;
  const heldoutLinesBaseline = runLineEval(makeLineScorer(defaultLine), ["heldout"]).heldout!;

  const [heldoutSearch] = runSearchEval([bestSearch], ["heldout"]);
  const [heldoutSearchBaseline] = runSearchEval([{ titleWeight: TITLE_WEIGHT, rrfK: RRF_K }], ["heldout"]);

  const syntheticTrajectories = syntheticOutputs()
    .filter((s) => s.split === "heldout")
    .map((s) =>
      evalFoldOutput(s.id, s.text, s.needles, {
        ...(s.command ? { command: s.command } : {}),
        ...(s.intent ? { intent: s.intent } : {}),
        budgetScales,
      }),
    );

  const runDaemonHeldout = opts.runDaemonHeldout !== false;
  const longSessions = runDaemonHeldout
    ? await runLongReplay({ scenarios: ["etl_pipeline_debug", "runbook_rag_audit"], budgetScales })
    : null;

  const syntheticLosses = syntheticTrajectories.filter((r) => !r.factsKept).length;
  const longLosses = longSessions
    ? longSessions.scenarios.reduce((n, s) => n + s.dynamic.missingChecks.length, 0)
    : 0;
  const factLosses = syntheticLosses + longLosses;

  const failures: string[] = [];
  if (factLosses > 0) failures.push(`held-out fact losses: ${factLosses} (must be 0)`);
  if (heldoutLines.mrr < heldoutLinesBaseline.mrr)
    failures.push(`held-out line MRR regressed (${heldoutLines.mrr} < ${heldoutLinesBaseline.mrr})`);
  if (heldoutSearch!.mrr < heldoutSearchBaseline!.mrr)
    failures.push(`held-out search MRR regressed (${heldoutSearch!.mrr} < ${heldoutSearchBaseline!.mrr})`);
  if (longSessions && !longSessions.passed) failures.push(...longSessions.failures);

  const toml = upsertExtractBudgetScalesToml("", budgetScales);
  const report: TrainingReport = {
    train: {
      lineParams: bestLine,
      devLines: bestLineMetrics,
      devLinesCandidatesTested: lineGrid.length,
      searchParams: bestSearch,
      devSearch: bestSearchRow,
      devSearchCandidatesTested: searchGrid.length,
      conformalParams: bestConformal,
      calibration: bestCal,
      budgetScales,
      devFoldChecks: devObs.items.length,
      devFactLosses: devLossesAfter,
    },
    heldout: {
      heldoutLines,
      heldoutLinesBaseline,
      heldoutSearch: heldoutSearch!,
      heldoutSearchBaseline: heldoutSearchBaseline!,
      syntheticTrajectories,
      longSessions,
      factLosses,
      passed: failures.length === 0,
      failures,
    },
    toml,
    passed: failures.length === 0,
  };

  if (opts.outJson) {
    mkdirSync(dirname(opts.outJson), { recursive: true });
    writeFileSync(opts.outJson, `${JSON.stringify(report, null, 2)}\n`);
  }

  return report;
}

export function renderTrainingReport(r: TrainingReport, opts: { tomlOnly?: boolean } = {}): string {
  if (opts.tomlOnly) return r.toml.trimEnd();
  const { train, heldout } = r;
  const lines = [
    "## Dynamic Parameter Training & Conformal Calibration Report\n",
    "### 1. Training Splits (`dev` + replay fixtures only)",
    `- Line ranking (tested ${train.devLinesCandidatesTested} configs on dev, n=${train.devLines.n}): b=${train.lineParams.b}, k1=${train.lineParams.k1}, maxDfShare=${train.lineParams.maxDfShare} -> hit@1=${train.devLines.hit1}, hit@5=${train.devLines.hit5}, MRR=${train.devLines.mrr}`,
    `- Archive search (tested ${train.devSearchCandidatesTested} configs on dev, n=${train.devSearch.n}): titleWeight=${train.searchParams.titleWeight}, rrfK=${train.searchParams.rrfK} -> hit@1=${train.devSearch.hit1}, hit@5=${train.devSearch.hit5}, MRR=${train.devSearch.mrr}`,
    `- Conformal calibration (targetAlpha=${train.conformalParams.targetAlpha}, extraTurnTokens=${train.conformalParams.extraTurnTokens}): ${train.devFoldChecks} dev outputs, net trajectory savings=${train.calibration.netTrajectorySavings.toLocaleString()} tok, dev fact losses=${train.devFactLosses}`,
    "",
    "### 2. Held-Out Validation (evaluated once after locking parameters)",
    `- Held-out lines (n=${heldout.heldoutLines.n}): tuned MRR=${heldout.heldoutLines.mrr} vs default MRR=${heldout.heldoutLinesBaseline.mrr} (hit@1 ${heldout.heldoutLines.hit1} vs ${heldout.heldoutLinesBaseline.hit1})`,
    `- Held-out search (n=${heldout.heldoutSearch.n}): tuned MRR=${heldout.heldoutSearch.mrr} vs default MRR=${heldout.heldoutSearchBaseline.mrr} (hit@1 ${heldout.heldoutSearch.hit1} vs ${heldout.heldoutSearchBaseline.hit1})`,
    "",
    "| held-out surface | extractor | in tokens | out tokens | saved % | facts kept |",
    "|---|---|---:|---:|---:|---|",
    ...heldout.syntheticTrajectories.map(
      (t) =>
        `| ${t.id} | ${t.extractor} | ${t.tokensIn} | ${t.tokensOut} | ${t.savedPct}% | ${t.factsKept ? "yes" : `**no** (${t.missing.join(", ")})`} |`,
    ),
  ];

  if (heldout.longSessions) {
    const a = heldout.longSessions.aggregate;
    lines.push(
      "",
      `- Held-out daemon long sessions (${heldout.longSessions.scenarios.map((s) => s.scenario).join(", ")}): ${a.savedDynamicPct}% savings (${a.tokensWithout.toLocaleString()} -> ${a.tokensWithDynamic.toLocaleString()}), post-compaction recall ${a.recallDynamicPct}%, p95 hook ${a.p95HookLatencyMs} ms`,
    );
  }

  lines.push(
    "",
    `Held-out fact losses: ${heldout.factLosses} · Validation gate: ${r.passed ? "pass" : `FAIL (${heldout.failures.join("; ")})`}`,
    "",
    "### 3. Ready-to-apply `~/.sieve/config.toml` snippet",
    "```toml",
    r.toml.trimEnd(),
    "```",
  );
  return lines.join("\n");
}
