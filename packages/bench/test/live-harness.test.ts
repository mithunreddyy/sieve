import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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

  test("long-session compaction fixtures fail pre-fix, pass post-fix, and report cleanly", () => {
    const longTasks = JSON.parse(readFileSync(join(LIVE_DIR, "tasks_long.json"), "utf8")) as Record<
      string,
      { phases: Array<{ name: string; compact?: boolean; prompt: string }>; check: string[] }
    >;
    expect(Object.keys(longTasks)).toEqual(["incident_compaction", "monorepo_migration"]);
    for (const spec of Object.values(longTasks)) {
      expect(spec.phases.some((p) => p.compact === true)).toBe(true);
      expect(spec.phases.length).toBeGreaterThanOrEqual(8);
    }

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
    ];
    writeFileSync(sampleJsonl, `${sampleRows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    const repOut = execFileSync("python3", ["-I", join(LIVE_DIR, "report_long.py"), sampleJsonl], {
      encoding: "utf8",
    });
    expect(repOut).toContain("incident_compaction");
    expect(repOut).toContain("+37.3%");
    expect(repOut).toContain("0/1 · 1/1");
  });
});
