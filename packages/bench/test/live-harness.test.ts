import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LONG_SCENARIOS, runLongReplay } from "../src/long_replay.ts";
import { runTrainingLoop } from "../src/tune.ts";

const LIVE_DIR = resolve(import.meta.dir, "../live");
let tmp: string;

beforeAll(() => {
  tmp = mkdtempSync("/tmp/sv-live-harness-");
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("live benchmark harnesses (10-task heldout + 30+ turn compaction sessions)", () => {
  test("expanded held-out set materializes 10 deterministic solvable tasks", () => {
    const tasks = JSON.parse(readFileSync(join(LIVE_DIR, "tasks_heldout.json"), "utf8")) as Record<
      string,
      { prompt: string; check: string[] }
    >;
    expect(Object.keys(tasks).length).toBe(10);

    // Spot check new solvable held-out fixtures pre-fix fail -> post-fix pass
    const pyDir = join(tmp, "pytest_traceback");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_heldout.py"), "pytest_traceback", pyDir]);
    expect(() => execFileSync("./pytest.sh", { cwd: pyDir })).toThrow();
    writeFileSync(
      join(pyDir, "src/quota.ts"),
      "export const MAX_BURST = 100;\nexport const RETENTION_FLAG = false;\n",
    );
    try {
      execFileSync("./pytest.sh", { cwd: pyDir, stdio: "pipe" });
    } catch (e) {
      const out = (e as { stdout?: Buffer }).stdout?.toString() ?? "";
      expect(out).toContain("219 passed, 1 failed");
      expect(out).toContain("test_audit_retention");
    }

    const refDir = join(tmp, "refactor_symbol");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_heldout.py"), "refactor_symbol", refDir]);
    expect(Buffer.byteLength(readFileSync(join(refDir, "src/engine/rate_limiter.ts")))).toBeGreaterThan(
      16 * 1024,
    );
    expect(() => execFileSync("./unit.sh", { cwd: refDir })).toThrow();
    const src = readFileSync(join(refDir, "src/engine/rate_limiter.ts"), "utf8").replace(
      "windowSeconds = 30",
      "windowSeconds = 60",
    );
    writeFileSync(join(refDir, "src/engine/rate_limiter.ts"), src);
    expect(execFileSync("./unit.sh", { cwd: refDir, encoding: "utf8" })).toContain("OK_LIMITER_60");

    const migDir = join(tmp, "migration_rollback");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_heldout.py"), "migration_rollback", migDir]);
    expect(() => execFileSync("./migrate.sh", { cwd: migDir })).toThrow();
    writeFileSync(join(migDir, "config/migrations.toml"), "timeout_ms = 5000\nstrict_lock = true\n");
    expect(execFileSync("./migrate.sh", { cwd: migDir, encoding: "utf8" })).toContain("Applied 285 steps.");
  });

  test("all 6 long-session compaction fixtures fail pre-fix, pass post-fix, and report cleanly", () => {
    const longTasks = JSON.parse(readFileSync(join(LIVE_DIR, "tasks_long.json"), "utf8")) as Record<
      string,
      { phases: Array<{ name: string; compact?: boolean; prompt: string }>; check: string[] }
    >;
    expect(Object.keys(longTasks)).toEqual([...LONG_SCENARIOS]);
    for (const spec of Object.values(longTasks)) {
      expect(spec.phases.some((p) => p.compact === true)).toBe(true);
      expect(spec.phases.length).toBeGreaterThanOrEqual(8);
    }

    // 1. incident_compaction
    const incDir = join(tmp, "incident_compaction");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_long.py"), "incident_compaction", incDir]);
    expect(Buffer.byteLength(readFileSync(join(incDir, "src/engine/scheduler.ts")))).toBeGreaterThan(
      16 * 1024,
    );
    expect(() => execFileSync("./verify_all.sh", { cwd: incDir })).toThrow();
    writeFileSync(
      join(incDir, "src/engine/scheduler.ts"),
      readFileSync(join(incDir, "src/engine/scheduler.ts"), "utf8").replace(
        "maxConcurrent = 1",
        "maxConcurrent = 8",
      ),
    );
    writeFileSync(
      join(incDir, "src/engine/limiter.ts"),
      readFileSync(join(incDir, "src/engine/limiter.ts"), "utf8").replace(
        "burstMultiplier = 1",
        "burstMultiplier = 4",
      ),
    );
    writeFileSync(join(incDir, "config/timeout.toml"), "connect_ms = 200\ndrain_ms = 2500\n");
    expect(execFileSync("./verify_all.sh", { cwd: incDir, encoding: "utf8" })).toContain(
      "ALL_240_CHECKS_PASSED",
    );

    // 2. monorepo_migration
    const migDir = join(tmp, "monorepo_migration");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_long.py"), "monorepo_migration", migDir]);
    expect(() => execFileSync("./check_all.sh", { cwd: migDir })).toThrow();
    writeFileSync(
      join(migDir, "src/core/router.ts"),
      readFileSync(join(migDir, "src/core/router.ts"), "utf8").replace("legacyV1 = true", "legacyV1 = false"),
    );
    writeFileSync(
      join(migDir, "src/core/storage.ts"),
      readFileSync(join(migDir, "src/core/storage.ts"), "utf8").replace(
        "strictMode = false",
        "strictMode = true",
      ),
    );
    writeFileSync(
      join(migDir, "config/migration.json"),
      `${JSON.stringify({ batchSize: 500, table: "ledger_entries_v2" }, null, 2)}\n`,
    );
    expect(execFileSync("./check_all.sh", { cwd: migDir, encoding: "utf8" })).toContain(
      "MIGRATION_180_GREEN",
    );

    // 3. ts_workspace_refactor
    const tsDir = join(tmp, "ts_workspace_refactor");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_long.py"), "ts_workspace_refactor", tsDir]);
    expect(Buffer.byteLength(readFileSync(join(tsDir, "src/types/contracts.ts")))).toBeGreaterThan(20 * 1024);
    expect(Buffer.byteLength(readFileSync(join(tsDir, "src/services/ledger.ts")))).toBeGreaterThan(20 * 1024);
    expect(Buffer.byteLength(readFileSync(join(tsDir, "src/services/dispatcher.ts")))).toBeGreaterThan(
      20 * 1024,
    );
    expect(() => execFileSync("./tsc_check.sh", { cwd: tsDir })).toThrow();
    expect(() => execFileSync("./vitest_suite.sh", { cwd: tsDir })).toThrow();
    writeFileSync(
      join(tsDir, "src/services/ledger.ts"),
      readFileSync(join(tsDir, "src/services/ledger.ts"), "utf8")
        .replace("settlementWindowSec = 30", "settlementWindowSec = 120")
        .replace('idempotencyScope = "global"', 'idempotencyScope = "tenant"'),
    );
    writeFileSync(
      join(tsDir, "src/services/dispatcher.ts"),
      readFileSync(join(tsDir, "src/services/dispatcher.ts"), "utf8").replace("retryCap = 2", "retryCap = 5"),
    );
    expect(execFileSync("./tsc_check.sh", { cwd: tsDir, encoding: "utf8" })).toContain("TSC_WORKSPACE_CLEAN");
    expect(execFileSync("./vitest_suite.sh", { cwd: tsDir, encoding: "utf8" })).toContain("VITEST_220_GREEN");

    // 4. log_forensics_chain
    const logDir = join(tmp, "log_forensics_chain");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_long.py"), "log_forensics_chain", logDir]);
    expect(Buffer.byteLength(readFileSync(join(logDir, "logs/gateway.ndjson")))).toBeGreaterThan(60 * 1024);
    expect(Buffer.byteLength(readFileSync(join(logDir, "logs/stacktraces.log")))).toBeGreaterThan(45 * 1024);
    expect(Buffer.byteLength(readFileSync(join(logDir, "metrics/cluster.csv")))).toBeGreaterThan(25 * 1024);
    expect(Buffer.byteLength(readFileSync(join(logDir, "snapshots/deploy_state.json")))).toBeGreaterThan(
      30 * 1024,
    );
    expect(() => execFileSync("./forensics_verify.sh", { cwd: logDir })).toThrow();
    writeFileSync(
      join(logDir, "src/cluster/ring.ts"),
      readFileSync(join(logDir, "src/cluster/ring.ts"), "utf8").replace(
        "quorumAckThreshold = 1",
        "quorumAckThreshold = 3",
      ),
    );
    writeFileSync(join(logDir, "config/clearing.toml"), "max_inflight = 64\nquorum_timeout_ms = 1500\n");
    expect(execFileSync("./forensics_verify.sh", { cwd: logDir, encoding: "utf8" })).toContain(
      "FORENSICS_210_VERIFIED",
    );

    // 5. etl_pipeline_debug
    const etlDir = join(tmp, "etl_pipeline_debug");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_long.py"), "etl_pipeline_debug", etlDir]);
    expect(() => execFileSync("./run_pytest.sh", { cwd: etlDir })).toThrow();
    expect(() => execFileSync("./run_lint.sh", { cwd: etlDir })).toThrow();
    writeFileSync(
      join(etlDir, "src/etl/loader.py"),
      readFileSync(join(etlDir, "src/etl/loader.py"), "utf8")
        .replace("batch_chunk_size = 10", "batch_chunk_size = 250")
        .replace("dedup_window_hours = 1", "dedup_window_hours = 24"),
    );
    writeFileSync(
      join(etlDir, "src/etl/validator.py"),
      readFileSync(join(etlDir, "src/etl/validator.py"), "utf8").replace(
        "strict_schema_check = False",
        "strict_schema_check = True",
      ),
    );
    expect(execFileSync("./verify_etl.sh", { cwd: etlDir, encoding: "utf8" })).toContain("ETL_ALL_225_GREEN");

    // 6. runbook_rag_audit
    const rbDir = join(tmp, "runbook_rag_audit");
    execFileSync("python3", ["-I", join(LIVE_DIR, "make_long.py"), "runbook_rag_audit", rbDir]);
    expect(Buffer.byteLength(readFileSync(join(rbDir, "docs/sre_runbook.md")))).toBeGreaterThan(35 * 1024);
    expect(() => execFileSync("./audit_drift.sh", { cwd: rbDir })).toThrow();
    writeFileSync(
      join(rbDir, "config/prod.env"),
      "ENV=prod\nP99_SLO_MS=180\nFAILOVER_QUORUM_MIN=3\nHEARTBEAT_INTERVAL_MS=1500\n",
    );
    writeFileSync(
      join(rbDir, "config/prod_runtime.toml"),
      "heartbeat_interval_ms = 1500\nfailover_quorum = 3\np99_budget_ms = 180\n",
    );
    expect(execFileSync("./audit_drift.sh", { cwd: rbDir, encoding: "utf8" })).toContain(
      "DRIFT_AUDIT_195_CLEAN",
    );

    // Report scripts: all pairs vs warm pairs (rep >= 1)
    const sampleJsonl = join(tmp, "long-sample.jsonl");
    const sampleRows = [
      {
        id: "long-incident_compaction-baseline-0",
        task: "incident_compaction",
        arm: "baseline",
        rep: 0,
        success: false,
        cost: 0.142,
        turns: 34,
        compactions: 1,
        peak_ctx: 118000,
        final_ctx: 39000,
      },
      {
        id: "long-incident_compaction-sieve-0",
        task: "incident_compaction",
        arm: "sieve",
        rep: 0,
        success: true,
        cost: 0.089,
        turns: 31,
        compactions: 1,
        peak_ctx: 54000,
        final_ctx: 28000,
      },
      {
        id: "long-incident_compaction-baseline-1",
        task: "incident_compaction",
        arm: "baseline",
        rep: 1,
        success: false,
        cost: 0.12,
        turns: 34,
        compactions: 1,
        peak_ctx: 115000,
        final_ctx: 38000,
      },
      {
        id: "long-incident_compaction-sieve-1",
        task: "incident_compaction",
        arm: "sieve",
        rep: 1,
        success: true,
        cost: 0.06,
        turns: 30,
        compactions: 1,
        peak_ctx: 48000,
        final_ctx: 24000,
      },
    ];
    writeFileSync(sampleJsonl, `${sampleRows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    const repOut = execFileSync("python3", ["-I", join(LIVE_DIR, "report_long.py"), sampleJsonl], {
      encoding: "utf8",
    });
    expect(repOut).toContain("incident_compaction");
    expect(repOut).toContain("warm pairs (rep >= 1)");
    expect(repOut).toContain("0/2 · 2/2");

    const dolOut = execFileSync("python3", ["-I", join(LIVE_DIR, "dollars.py"), sampleJsonl], {
      encoding: "utf8",
    });
    expect(dolOut).toContain("all pairs");
    expect(dolOut).toContain("warm pairs (rep >= 1)");
    expect(dolOut).toContain("+50.0%");
  });

  test("bench sessions: daemon-backed 30+ turn replay passes >=60% savings and 100% recall across all 6 domains", async () => {
    const report = await runLongReplay();
    expect(report.scenarios).toHaveLength(6);
    for (const s of report.scenarios) {
      expect(s.turns).toBeGreaterThanOrEqual(30);
      expect(s.dynamic.postCompactionRecallPct).toBe(100);
    }
    expect(report.aggregate.savedDynamicPct).toBeGreaterThanOrEqual(60);
    expect(report.aggregate.recallDynamicPct).toBe(100);
    expect(report.passed).toBe(true);
  }, 30_000);

  test("bench train: leak-free dev training + held-out validation writes summary JSON and valid TOML", async () => {
    const outJson = join(tmp, "train-summary.json");
    const report = await runTrainingLoop({ outJson, runDaemonHeldout: true });
    expect(report.heldout.factLosses).toBe(0);
    expect(report.passed).toBe(true);
    expect(report.toml).toContain("[extract.budget_scales]");
    expect(existsSync(outJson)).toBe(true);
    const parsed = JSON.parse(readFileSync(outJson, "utf8")) as {
      passed: boolean;
      heldout: { factLosses: number };
    };
    expect(parsed.passed).toBe(true);
    expect(parsed.heldout.factLosses).toBe(0);
  }, 30_000);
});
