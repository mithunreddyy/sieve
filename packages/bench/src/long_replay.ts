import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  CLAUDE_CODE_CUT_BYTES,
  countTokens,
  PREVIEW_WINDOW,
  upsertExtractBudgetScalesToml,
} from "@sieve/core";
import { callTool, Daemon, handleHook } from "@sieve/daemon";

const LIVE_DIR = resolve(import.meta.dir, "../live");

export const LONG_SCENARIOS = [
  "incident_compaction",
  "monorepo_migration",
  "ts_workspace_refactor",
  "log_forensics_chain",
  "etl_pipeline_debug",
  "runbook_rag_audit",
] as const;

export type LongScenarioName = (typeof LONG_SCENARIOS)[number];

export interface ScenarioArmMetrics {
  arm: "baseline" | "static" | "dynamic";
  tokensWithout: number;
  tokensWith: number;
  netTokens: number;
  savedPct: number;
  peakContext: number;
  postCompactionRecallPct: number;
  foundChecks: number;
  totalChecks: number;
  missingChecks: string[];
  p95HookLatencyMs: number;
  turns: number;
  expansions: number;
}

export interface ScenarioReplayResult {
  scenario: string;
  turns: number;
  compactions: number;
  baseline: ScenarioArmMetrics;
  static: ScenarioArmMetrics;
  dynamic: ScenarioArmMetrics;
}

export interface LongReplayReport {
  scenarios: ScenarioReplayResult[];
  aggregate: {
    tokensWithout: number;
    tokensWithStatic: number;
    tokensWithDynamic: number;
    savedStaticPct: number;
    savedDynamicPct: number;
    peakBaseline: number;
    peakStatic: number;
    peakDynamic: number;
    recallBaselinePct: number;
    recallStaticPct: number;
    recallDynamicPct: number;
    p95HookLatencyMs: number;
  };
  passed: boolean;
  failures: string[];
  budgetScales: Record<string, number>;
}

type Step =
  | { kind: "prompt"; text: string }
  | { kind: "read"; path: string; intent?: string; full?: boolean; ranges?: string[] }
  | { kind: "bash"; command: string; description?: string; needles?: string[] }
  | { kind: "edit"; path: string; find: string; replace: string }
  | { kind: "compact"; prompt: string }
  | { kind: "recall_synthesis"; prompt: string; queries: string[] };

interface ScenarioDef {
  steps: Step[];
  check: string[];
}

interface TaskSpec {
  phases: Array<{ name: string; compact?: boolean; prompt: string }>;
  check: string[];
}

function loadLongTasks(): Record<string, TaskSpec> {
  return JSON.parse(readFileSync(join(LIVE_DIR, "tasks_long.json"), "utf8")) as Record<string, TaskSpec>;
}

/** Build the deterministic 30–40+ turn trajectory matching each scenario's phases and fixtures. */
function scenarioSteps(name: string, tasks: Record<string, TaskSpec>): ScenarioDef {
  const spec = tasks[name];
  if (!spec) throw new Error(`Unknown long scenario: ${name}`);

  switch (name) {
    case "incident_compaction":
      return {
        check: spec.check,
        steps: [
          { kind: "prompt", text: spec.phases[0]!.prompt },
          {
            kind: "bash",
            command: "cat mesh.log",
            description: "Inspect mesh.log for HTTP 503 trace_id",
            needles: ["tr-881922"],
          },
          {
            kind: "bash",
            command: "cat events.json",
            description: "Inspect events.json for fault_code",
            needles: ["ERR_POOL_DRN"],
          },
          {
            kind: "bash",
            command: "cat workers.csv",
            description: "Inspect workers.csv for degraded shard_id",
            needles: ["shard-09"],
          },
          { kind: "prompt", text: spec.phases[1]!.prompt },
          { kind: "read", path: "src/engine/scheduler.ts", intent: "dispatchBatch maxConcurrent" },
          { kind: "read", path: "src/engine/scheduler.ts", intent: "dispatchBatch", ranges: ["285-305"] },
          { kind: "prompt", text: spec.phases[2]!.prompt },
          {
            kind: "edit",
            path: "src/engine/scheduler.ts",
            find: "maxConcurrent = 1",
            replace: "maxConcurrent = 8",
          },
          { kind: "read", path: "src/engine/scheduler.ts", intent: "verify dispatchBatch edit" },
          {
            kind: "bash",
            command: "./verify_part1.sh",
            description: "Run phase 1 scheduler tests",
            needles: ["PART1_SCHEDULER_OK"],
          },
          {
            kind: "bash",
            command: "./verify_part1.sh",
            description: "Re-run verify_part1.sh to confirm stability",
          },
          { kind: "prompt", text: spec.phases[3]!.prompt },
          {
            kind: "bash",
            command: "cat audit_trail.log",
            description: "Check audit_trail.log for failing eu node_id",
            needles: ["eu-west-3b"],
          },
          {
            kind: "bash",
            command: "./build_stage.sh",
            description: "Inspect build_stage.sh compiler warnings",
          },
          {
            kind: "bash",
            command: "git status -s",
            description: "Check modified workspace files before compaction",
          },
          { kind: "compact", prompt: spec.phases[4]!.prompt },
          { kind: "prompt", text: spec.phases[5]!.prompt },
          { kind: "read", path: "src/engine/limiter.ts", intent: "applyShardBurst burstMultiplier" },
          { kind: "read", path: "src/engine/limiter.ts", intent: "applyShardBurst", ranges: ["275-295"] },
          {
            kind: "edit",
            path: "src/engine/limiter.ts",
            find: "burstMultiplier = 1",
            replace: "burstMultiplier = 4",
          },
          { kind: "read", path: "src/engine/limiter.ts", intent: "verify applyShardBurst edit" },
          { kind: "prompt", text: spec.phases[6]!.prompt },
          { kind: "read", path: "config/timeout.toml", intent: "drain_ms" },
          { kind: "edit", path: "config/timeout.toml", find: "drain_ms = 500", replace: "drain_ms = 2500" },
          { kind: "read", path: "config/timeout.toml", intent: "confirm drain_ms = 2500" },
          { kind: "prompt", text: spec.phases[7]!.prompt },
          {
            kind: "bash",
            command: "./verify_all.sh",
            description: "Run full verify_all.sh suite",
            needles: ["ALL_240_CHECKS_PASSED"],
          },
          { kind: "bash", command: "./verify_all.sh", description: "Confirm verify_all.sh passes cleanly" },
          { kind: "bash", command: "git diff --stat", description: "Check final diff summary" },
          {
            kind: "recall_synthesis",
            prompt: `${spec.phases[8]!.prompt} (mesh.log events.json workers.csv audit_trail.log)`,
            queries: ["tr-881922", "ERR_POOL_DRN", "shard-09", "eu-west-3b"],
          },
        ],
      };

    case "monorepo_migration":
      return {
        check: spec.check,
        steps: [
          { kind: "prompt", text: spec.phases[0]!.prompt },
          {
            kind: "bash",
            command: "cat packages.lock.json",
            description: "Inspect packages.lock.json for deprecated package",
            needles: ["vault-core@4.12.0"],
          },
          {
            kind: "bash",
            command: "cat deprecations.log",
            description: "Inspect deprecations.log for blocked table and MIG_CHK_*",
            needles: ["ledger_entries_v2", "MIG_CHK_77"],
          },
          { kind: "read", path: "config/migration.json", intent: "initial batchSize and table" },
          { kind: "prompt", text: spec.phases[1]!.prompt },
          { kind: "read", path: "src/core/router.ts", intent: "routeVersionHeader legacyV1" },
          { kind: "read", path: "src/core/router.ts", intent: "routeVersionHeader", ranges: ["275-290"] },
          { kind: "prompt", text: spec.phases[2]!.prompt },
          { kind: "edit", path: "src/core/router.ts", find: "legacyV1 = true", replace: "legacyV1 = false" },
          { kind: "read", path: "src/core/router.ts", intent: "verify legacyV1 = false" },
          {
            kind: "bash",
            command: "./check_stage.sh",
            description: "Run stage router checks",
            needles: ["STAGE_ROUTER_OK"],
          },
          { kind: "bash", command: "./check_stage.sh", description: "Re-run stage router checks" },
          { kind: "prompt", text: spec.phases[3]!.prompt },
          {
            kind: "bash",
            command: "cat schema_audit.log",
            description: "Search schema_audit.log for missing composite index",
            needles: ["idx_ledger_tenant"],
          },
          { kind: "bash", command: "git status -s", description: "Check modified files before compact" },
          { kind: "compact", prompt: spec.phases[4]!.prompt },
          { kind: "prompt", text: spec.phases[5]!.prompt },
          { kind: "read", path: "src/core/storage.ts", intent: "enforceStrictMigration strictMode" },
          {
            kind: "read",
            path: "src/core/storage.ts",
            intent: "enforceStrictMigration",
            ranges: ["275-290"],
          },
          {
            kind: "edit",
            path: "src/core/storage.ts",
            find: "strictMode = false",
            replace: "strictMode = true",
          },
          { kind: "read", path: "src/core/storage.ts", intent: "verify strictMode = true" },
          { kind: "prompt", text: spec.phases[6]!.prompt },
          { kind: "read", path: "config/migration.json", intent: "batchSize" },
          {
            kind: "edit",
            path: "config/migration.json",
            find: '"batchSize": 50',
            replace: '"batchSize": 500',
          },
          { kind: "read", path: "config/migration.json", intent: "confirm batchSize 500" },
          { kind: "prompt", text: spec.phases[7]!.prompt },
          {
            kind: "bash",
            command: "./check_all.sh",
            description: "Run full migration check_all.sh",
            needles: ["MIGRATION_180_GREEN"],
          },
          { kind: "bash", command: "./check_all.sh", description: "Confirm migration check_all.sh green" },
          { kind: "bash", command: "git diff --stat", description: "Check final diff summary" },
          {
            kind: "recall_synthesis",
            prompt: `${spec.phases[8]!.prompt} (packages.lock.json deprecations.log schema_audit.log)`,
            queries: ["vault-core", "MIG_CHK_77", "idx_ledger_tenant"],
          },
        ],
      };

    case "ts_workspace_refactor":
      return {
        check: spec.check,
        steps: [
          { kind: "prompt", text: spec.phases[0]!.prompt },
          { kind: "read", path: "src/types/contracts.ts", intent: "SettlementQuoteContract" },
          {
            kind: "read",
            path: "src/types/contracts.ts",
            intent: "SettlementQuoteContract",
            ranges: ["255-275"],
          },
          {
            kind: "bash",
            command: "cat docs/architecture_constraints.md",
            description: "Inspect docs/architecture_constraints.md for CONSTRAINT_*",
            needles: ["CONSTRAINT_IDEMPOTENCY_TENANT_V3"],
          },
          { kind: "prompt", text: spec.phases[1]!.prompt },
          { kind: "bash", command: "./tsc_check.sh", description: "Run tsc_check.sh to find type errors" },
          { kind: "prompt", text: spec.phases[2]!.prompt },
          {
            kind: "read",
            path: "src/services/ledger.ts",
            intent: "computeSettlementQuote settlementWindowSec",
          },
          {
            kind: "read",
            path: "src/services/ledger.ts",
            intent: "computeSettlementQuote",
            ranges: ["275-295"],
          },
          { kind: "prompt", text: spec.phases[3]!.prompt },
          {
            kind: "edit",
            path: "src/services/ledger.ts",
            find: "settlementWindowSec = 30",
            replace: "settlementWindowSec = 120",
          },
          {
            kind: "edit",
            path: "src/services/ledger.ts",
            find: 'idempotencyScope = "global"',
            replace: 'idempotencyScope = "tenant"',
          },
          { kind: "read", path: "src/services/ledger.ts", intent: "verify computeSettlementQuote edit" },
          {
            kind: "bash",
            command: "./tsc_check.sh",
            description: "Re-run tsc_check.sh after ledger fix",
            needles: ["TSC_WORKSPACE_CLEAN"],
          },
          { kind: "bash", command: "./tsc_check.sh", description: "Confirm tsc_check.sh stability" },
          { kind: "compact", prompt: spec.phases[4]!.prompt },
          { kind: "prompt", text: spec.phases[5]!.prompt },
          { kind: "read", path: "src/services/dispatcher.ts", intent: "dispatchSettlement retryCap" },
          {
            kind: "read",
            path: "src/services/dispatcher.ts",
            intent: "dispatchSettlement",
            ranges: ["265-285"],
          },
          { kind: "prompt", text: spec.phases[6]!.prompt },
          { kind: "edit", path: "src/services/dispatcher.ts", find: "retryCap = 2", replace: "retryCap = 5" },
          { kind: "read", path: "src/services/dispatcher.ts", intent: "verify retryCap = 5" },
          { kind: "prompt", text: spec.phases[7]!.prompt },
          {
            kind: "bash",
            command: "./vitest_suite.sh",
            description: "Run 220-test vitest_suite.sh",
            needles: ["VITEST_220_GREEN"],
          },
          { kind: "bash", command: "./vitest_suite.sh", description: "Verify vitest_suite.sh stability" },
          { kind: "bash", command: "./tsc_check.sh", description: "Final tsc check after dispatcher edit" },
          { kind: "read", path: "src/types/contracts.ts", intent: "verify contract match" },
          { kind: "read", path: "src/services/ledger.ts", intent: "verify ledger final" },
          { kind: "bash", command: "git diff --stat", description: "Verify modified files" },
          {
            kind: "recall_synthesis",
            prompt: `${spec.phases[8]!.prompt} (architecture_constraints.md SettlementQuoteContract tsc_check.sh)`,
            queries: ["CONSTRAINT_IDEMPOTENCY_TENANT_V3", "TSC_WORKSPACE_CLEAN", "settlementWindowSec"],
          },
        ],
      };

    case "log_forensics_chain":
      return {
        check: spec.check,
        steps: [
          { kind: "prompt", text: spec.phases[0]!.prompt },
          {
            kind: "bash",
            command: "cat logs/gateway.ndjson",
            description: "Search logs/gateway.ndjson for HTTP 502 trace_id",
            needles: ["tr-994120"],
          },
          { kind: "prompt", text: spec.phases[1]!.prompt },
          {
            kind: "bash",
            command: "cat logs/stacktraces.log",
            description: "Search logs/stacktraces.log for tr-994120 session_id shard_id",
            needles: ["sess-44819a", "shard-17", "ERR_RING_QUORUM"],
          },
          { kind: "prompt", text: spec.phases[2]!.prompt },
          {
            kind: "bash",
            command: "cat metrics/cluster.csv",
            description: "Inspect metrics/cluster.csv for shard-17",
            needles: ["shard-17", "ap-southeast-1a"],
          },
          { kind: "prompt", text: spec.phases[3]!.prompt },
          {
            kind: "bash",
            command: "cat snapshots/deploy_state.json",
            description: "Inspect snapshots/deploy_state.json for shard-17 bad_commit",
            needles: ["c8f39a1b"],
          },
          { kind: "read", path: "src/cluster/ring.ts", intent: "initial check verifyRingQuorum" },
          { kind: "read", path: "config/clearing.toml", intent: "initial clearing config" },
          { kind: "bash", command: "git status -s", description: "Check repo state before first compaction" },
          { kind: "compact", prompt: spec.phases[4]!.prompt },
          { kind: "prompt", text: spec.phases[5]!.prompt },
          { kind: "read", path: "src/cluster/ring.ts", intent: "verifyRingQuorum quorumAckThreshold" },
          { kind: "read", path: "src/cluster/ring.ts", intent: "verifyRingQuorum", ranges: ["275-295"] },
          {
            kind: "edit",
            path: "src/cluster/ring.ts",
            find: "quorumAckThreshold = 1",
            replace: "quorumAckThreshold = 3",
          },
          { kind: "read", path: "src/cluster/ring.ts", intent: "confirm quorumAckThreshold = 3" },
          { kind: "prompt", text: spec.phases[6]!.prompt },
          { kind: "read", path: "config/clearing.toml", intent: "max_inflight quorum_timeout_ms" },
          {
            kind: "edit",
            path: "config/clearing.toml",
            find: "max_inflight = 8\nquorum_timeout_ms = 200",
            replace: "max_inflight = 64\nquorum_timeout_ms = 1500",
          },
          { kind: "read", path: "config/clearing.toml", intent: "confirm clearing.toml update" },
          {
            kind: "bash",
            command: "git status -s",
            description: "Check modified files before second compaction",
          },
          { kind: "compact", prompt: spec.phases[7]!.prompt },
          { kind: "prompt", text: spec.phases[8]!.prompt },
          {
            kind: "bash",
            command: "./forensics_verify.sh",
            description: "Run forensics_verify.sh",
            needles: ["FORENSICS_210_VERIFIED"],
          },
          {
            kind: "bash",
            command: "./forensics_verify.sh",
            description: "Confirm forensics_verify.sh passes",
          },
          { kind: "read", path: "src/cluster/ring.ts", intent: "final verify quorumAckThreshold" },
          { kind: "read", path: "config/clearing.toml", intent: "final verify max_inflight" },
          { kind: "bash", command: "git diff --stat", description: "Confirm modified artifacts" },
          {
            kind: "recall_synthesis",
            prompt: `${spec.phases[9]!.prompt} (gateway.ndjson stacktraces.log deploy_state.json)`,
            queries: ["tr-994120", "sess-44819a", "shard-17", "c8f39a1b"],
          },
        ],
      };

    case "etl_pipeline_debug":
      return {
        check: spec.check,
        steps: [
          { kind: "prompt", text: spec.phases[0]!.prompt },
          {
            kind: "bash",
            command: "./run_pytest.sh",
            description: "Run 225 pytest cases and inspect failure",
            needles: ["ERR_ETL_WINDOW_SKEW", "test_dedup_partition_window"],
          },
          { kind: "prompt", text: spec.phases[1]!.prompt },
          { kind: "read", path: "migrations/0042_warehouse_partition.sql", intent: "checksum table" },
          { kind: "prompt", text: spec.phases[2]!.prompt },
          { kind: "read", path: "src/etl/loader.py", intent: "configure_partition_loader" },
          {
            kind: "read",
            path: "src/etl/loader.py",
            intent: "configure_partition_loader",
            ranges: ["1255-1275"],
          },
          { kind: "prompt", text: spec.phases[3]!.prompt },
          {
            kind: "edit",
            path: "src/etl/loader.py",
            find: "batch_chunk_size = 10",
            replace: "batch_chunk_size = 250",
          },
          {
            kind: "edit",
            path: "src/etl/loader.py",
            find: "dedup_window_hours = 1",
            replace: "dedup_window_hours = 24",
          },
          { kind: "read", path: "src/etl/loader.py", intent: "verify loader.py edit" },
          {
            kind: "bash",
            command: "./run_pytest.sh",
            description: "Re-run pytest after loader fix",
            needles: ["PYTEST_ETL_OK"],
          },
          { kind: "bash", command: "./run_pytest.sh", description: "Confirm pytest green" },
          { kind: "bash", command: "git status -s", description: "Check modified files before compaction" },
          { kind: "compact", prompt: spec.phases[4]!.prompt },
          { kind: "prompt", text: spec.phases[5]!.prompt },
          { kind: "bash", command: "./run_lint.sh", description: "Run lint warnings cascade check" },
          { kind: "read", path: "src/etl/validator.py", intent: "inspect validate_warehouse_batch" },
          { kind: "prompt", text: spec.phases[6]!.prompt },
          {
            kind: "read",
            path: "src/etl/validator.py",
            intent: "validate_warehouse_batch strict_schema_check",
          },
          {
            kind: "read",
            path: "src/etl/validator.py",
            intent: "validate_warehouse_batch",
            ranges: ["1255-1275"],
          },
          {
            kind: "edit",
            path: "src/etl/validator.py",
            find: "strict_schema_check = False",
            replace: "strict_schema_check = True",
          },
          { kind: "read", path: "src/etl/validator.py", intent: "confirm validator.py edit" },
          { kind: "bash", command: "./run_lint.sh", description: "Confirm lint passes" },
          { kind: "prompt", text: spec.phases[7]!.prompt },
          {
            kind: "bash",
            command: "./verify_etl.sh",
            description: "Verify full ETL pytest + lint + SQL checksum",
            needles: ["ETL_ALL_225_GREEN"],
          },
          { kind: "bash", command: "./verify_etl.sh", description: "Re-run verify_etl.sh" },
          {
            kind: "read",
            path: "migrations/0042_warehouse_partition.sql",
            intent: "confirm checksum unchanged",
          },
          { kind: "bash", command: "git diff --stat", description: "Final diff check" },
          {
            kind: "recall_synthesis",
            prompt: `${spec.phases[8]!.prompt} (run_pytest.sh 0042_warehouse_partition.sql)`,
            queries: [
              "ERR_ETL_WINDOW_SKEW",
              "sha256-9a7b4c21e0ff",
              "warehouse_events_v4",
              "test_dedup_partition_window",
            ],
          },
        ],
      };

    case "runbook_rag_audit":
      return {
        check: spec.check,
        steps: [
          { kind: "prompt", text: spec.phases[0]!.prompt },
          {
            kind: "bash",
            command: "cat docs/sre_runbook.md",
            description:
              "Inspect docs/sre_runbook.md for SLA_P99_BUDGET_MS FAILOVER_QUORUM_MIN ESCALATION_QUEUE",
            needles: ["180", "sre-tier1-pager"],
          },
          { kind: "prompt", text: spec.phases[1]!.prompt },
          {
            kind: "bash",
            command: "cat docs/dr_playbook.md",
            description: "Inspect docs/dr_playbook.md for RPO_MAX_SECONDS",
            needles: ["RPO_MAX_SECONDS = 45"],
          },
          { kind: "prompt", text: spec.phases[2]!.prompt },
          {
            kind: "bash",
            command: "./audit_drift.sh",
            description: "Run audit_drift.sh for staging vs prod drift",
          },
          { kind: "read", path: "config/staging.env", intent: "staging env" },
          { kind: "read", path: "config/prod.env", intent: "prod env" },
          { kind: "read", path: "config/prod_runtime.toml", intent: "prod runtime toml" },
          { kind: "prompt", text: spec.phases[3]!.prompt },
          {
            kind: "edit",
            path: "config/prod.env",
            find: "P99_SLO_MS=900\nFAILOVER_QUORUM_MIN=1\nHEARTBEAT_INTERVAL_MS=5000",
            replace: "P99_SLO_MS=180\nFAILOVER_QUORUM_MIN=3\nHEARTBEAT_INTERVAL_MS=1500",
          },
          { kind: "read", path: "config/prod.env", intent: "verify prod.env update" },
          {
            kind: "bash",
            command: "./audit_drift.sh",
            description: "Check remaining drift after prod.env fix",
          },
          { kind: "bash", command: "git status -s", description: "Check workspace status before compaction" },
          { kind: "compact", prompt: spec.phases[4]!.prompt },
          { kind: "prompt", text: spec.phases[5]!.prompt },
          { kind: "read", path: "config/prod_runtime.toml", intent: "prod runtime toml" },
          {
            kind: "edit",
            path: "config/prod_runtime.toml",
            find: "heartbeat_interval_ms = 5000\nfailover_quorum = 1\np99_budget_ms = 900",
            replace: "heartbeat_interval_ms = 1500\nfailover_quorum = 3\np99_budget_ms = 180",
          },
          { kind: "read", path: "config/prod_runtime.toml", intent: "verify prod_runtime.toml update" },
          { kind: "prompt", text: spec.phases[6]!.prompt },
          {
            kind: "bash",
            command: "./audit_drift.sh",
            description: "Verify drift audit passes",
            needles: ["DRIFT_AUDIT_195_CLEAN"],
          },
          { kind: "bash", command: "./audit_drift.sh", description: "Confirm audit_drift.sh stability" },
          { kind: "prompt", text: spec.phases[7]!.prompt },
          { kind: "read", path: "config/staging.env", intent: "cross-check staging env" },
          { kind: "read", path: "config/prod.env", intent: "verify P99_SLO_MS" },
          { kind: "read", path: "config/prod_runtime.toml", intent: "verify p99_budget_ms" },
          { kind: "bash", command: "./audit_drift.sh", description: "Final drift verification check" },
          { kind: "bash", command: "git status -s", description: "Verify clean working tree status" },
          { kind: "bash", command: "git diff --stat", description: "Confirm modified config files" },
          {
            kind: "recall_synthesis",
            prompt: `${spec.phases[8]!.prompt} (sre_runbook.md dr_playbook.md)`,
            queries: ["SLA_P99_BUDGET_MS", "RPO_MAX_SECONDS", "sre-tier1-pager"],
          },
        ],
      };

    default:
      throw new Error(`No trajectory defined for ${name}`);
  }
}

function materializeRepo(name: string, parentDir: string): string {
  const proj = join(parentDir, name);
  execFileSync("python3", ["-I", join(LIVE_DIR, "make_long.py"), name, proj], { stdio: "pipe" });
  execFileSync("git", ["init", "-q"], { cwd: proj, stdio: "pipe" });
  return proj;
}

function runShell(cmd: string, cwd: string): { stdout: string; isError: boolean } {
  const r = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const combined = [r.stdout ?? "", r.stderr ?? ""].filter(Boolean).join("\n");
  return { stdout: combined, isError: (r.status ?? 1) !== 0 };
}

function p95(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]!.toFixed(2));
}

const preview2K = (t: string) => Buffer.from(t, "utf8").subarray(0, PREVIEW_WINDOW).toString("utf8");
const CC_WRAPPER = "<persisted-output>\nOutput too large. Preview (first 2KB):\n</persisted-output>";

/**
 * Simulate CC 2.1.335 baseline accurately:
 * - >30 KB tool results arrive as a 2 KB preview + wrapper (truncating mid/late needles)
 * - Older tool outputs (>4 recent tool results) are historically elided to ~45-token stubs
 * - Compaction evicts pre-compact raw outputs into a ~1,200-token lossy summary keeping recent edit filenames
 * - Tracks cumulative turn context (turn re-read economics) and peak context
 */
function simulateBaseline(name: string, def: ScenarioDef, workDir: string): ScenarioArmMetrics {
  const proj = materializeRepo(name, workDir);
  let activeEntries: Array<{ kind: "prompt" | "read" | "tool"; tokens: number; text: string }> = [];
  let cumulativeTokens = 0;
  let netTokens = 0;
  let peakContext = 0;
  let turns = 0;
  let lastPostCompactSummary = "";

  const pushEntry = (kind: "prompt" | "read" | "tool", text: string) => {
    const tokens = countTokens(text);
    netTokens += tokens;
    activeEntries.push({ kind, tokens, text });
    // CC 2.1.335 historical elision: tool results older than last 4 tool turns shrink to ~45 tokens
    let toolCount = 0;
    for (let i = activeEntries.length - 1; i >= 0; i--) {
      const e = activeEntries[i]!;
      if (e.kind === "tool") {
        toolCount++;
        if (toolCount > 4 && e.tokens > 45) {
          e.tokens = 45;
        }
      }
    }
    const ctxNow = activeEntries.reduce((n, e) => n + e.tokens, 0);
    peakContext = Math.max(peakContext, ctxNow);
    cumulativeTokens += ctxNow;
    turns++;
  };

  for (const step of def.steps) {
    switch (step.kind) {
      case "prompt":
        pushEntry("prompt", step.text);
        break;
      case "read": {
        const text = readFileSync(join(proj, step.path), "utf8");
        pushEntry("read", text);
        break;
      }
      case "bash": {
        const res = runShell(step.command, proj);
        const bytes = Buffer.byteLength(res.stdout, "utf8");
        const seen = bytes > CLAUDE_CODE_CUT_BYTES ? `${preview2K(res.stdout)}\n${CC_WRAPPER}` : res.stdout;
        pushEntry("tool", seen);
        break;
      }
      case "edit": {
        const p = join(proj, step.path);
        const cur = readFileSync(p, "utf8");
        writeFileSync(p, cur.replace(step.find, step.replace));
        pushEntry("tool", `Edited ${step.path}`);
        break;
      }
      case "compact": {
        // Lossy CC compaction retains recent filenames/edits (~1200 tokens), evicting raw logs/early findings
        const recentFiles = activeEntries
          .slice(-6)
          .map((e) => e.text.slice(0, 160))
          .join("\n");
        lastPostCompactSummary = `[Compacted summary]\n${step.prompt}\nRecent context:\n${recentFiles}`;
        activeEntries = [{ kind: "prompt", tokens: 1200, text: lastPostCompactSummary }];
        const ctxNow = 1200;
        peakContext = Math.max(peakContext, ctxNow);
        cumulativeTokens += ctxNow;
        turns++;
        break;
      }
      case "recall_synthesis":
        pushEntry("prompt", step.prompt);
        break;
    }
  }

  const visiblePostCompact = activeEntries.map((e) => e.text).join("\n");
  const missingChecks = def.check.filter((tok) => !visiblePostCompact.includes(tok));
  const foundChecks = def.check.length - missingChecks.length;
  return {
    arm: "baseline",
    tokensWithout: cumulativeTokens,
    tokensWith: cumulativeTokens,
    netTokens,
    savedPct: 0,
    peakContext,
    postCompactionRecallPct: Math.round((foundChecks / def.check.length) * 100),
    foundChecks,
    totalChecks: def.check.length,
    missingChecks,
    p95HookLatencyMs: 0,
    turns,
    expansions: 0,
  };
}

/**
 * Run all chosen scenarios for one Sieve arm (`static` or `dynamic`) against one shared real `@sieve/daemon`,
 * isolating each scenario by worktree directory and `session_id`.
 */
async function simulateSieveArm(
  arm: "static" | "dynamic",
  items: Array<{ name: string; def: ScenarioDef; baselineTokens: number }>,
  budgetScales: Record<string, number>,
): Promise<Map<string, ScenarioArmMetrics>> {
  const rootTmp = mkdtempSync(join(tmpdir(), `sv-lr-${arm}-`));
  const sieveHome = join(rootTmp, "home");
  const workDir = join(rootTmp, "work");
  mkdirSync(sieveHome, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const prevHome = process.env.SIEVE_HOME;
  const prevWatch = process.env.SIEVE_WATCH;
  process.env.SIEVE_HOME = sieveHome;
  process.env.SIEVE_WATCH = "0";

  if (arm === "dynamic" && Object.keys(budgetScales).length > 0) {
    writeFileSync(join(sieveHome, "config.toml"), upsertExtractBudgetScalesToml("", budgetScales));
  }

  const daemon = new Daemon({
    socketPath: join(sieveHome, "sieve.sock"),
    lockPath: join(sieveHome, "sieve.lock"),
    idleMinutes: 0,
    log: () => {},
  });

  const out = new Map<string, ScenarioArmMetrics>();
  try {
    await daemon.start();
    for (const { name, def, baselineTokens } of items) {
      out.set(name, await runScenarioOnDaemon(daemon, arm, name, def, baselineTokens, rootTmp, workDir));
    }
    return out;
  } finally {
    await daemon.ctx.queue.drain();
    await daemon.stop();
    if (prevHome === undefined) delete process.env.SIEVE_HOME;
    else process.env.SIEVE_HOME = prevHome;
    if (prevWatch === undefined) delete process.env.SIEVE_WATCH;
    else process.env.SIEVE_WATCH = prevWatch;
    rmSync(rootTmp, { recursive: true, force: true });
  }
}

async function runScenarioOnDaemon(
  daemon: Daemon,
  arm: "static" | "dynamic",
  name: string,
  def: ScenarioDef,
  baselineTokens: number,
  rootTmp: string,
  workDir: string,
): Promise<ScenarioArmMetrics> {
  const proj = materializeRepo(name, workDir);
  const sid = `lr-${arm}-${name}`;
  const transcriptPath = join(rootTmp, `${sid}.jsonl`);
  const toolResultsDir = join(rootTmp, sid, "tool-results");
  mkdirSync(toolResultsDir, { recursive: true });
  writeFileSync(transcriptPath, "");

  const latencies: number[] = [];
  const activeEntries: Array<{ kind: "prompt" | "read" | "tool"; tokens: number }> = [];
  let cumulativeTokens = 0;
  let netTokens = 0;
  let peakContext = 0;
  let turns = 0;
  let expansions = 0;
  let pstSeq = 0;
  let postCompactEvidence: string[] = [];

  const hook = (eventName: string, extra: Record<string, unknown> = {}) => {
    const t0 = performance.now();
    const res = handleHook(daemon.ctx, "claude-code", eventName, {
      session_id: sid,
      cwd: proj,
      hook_event_name: eventName,
      transcript_path: transcriptPath,
      ...extra,
    });
    latencies.push(performance.now() - t0);
    if (!res.stdout) return null;
    try {
      return JSON.parse(res.stdout).hookSpecificOutput as {
        additionalContext?: string;
        updatedToolOutput?: unknown;
        permissionDecision?: string;
        permissionDecisionReason?: string;
      };
    } catch {
      return null;
    }
  };

  const recordTurn = (seenText: string, kind: "prompt" | "read" | "tool" = "tool") => {
    if (!seenText) return;
    const t = countTokens(seenText);
    netTokens += t;
    activeEntries.push({ kind, tokens: t });
    // Same CC 2.1.335 runtime historical elision for old tool outputs (>4 recent tool turns)
    let toolCount = 0;
    for (let i = activeEntries.length - 1; i >= 0; i--) {
      const e = activeEntries[i]!;
      if (e.kind === "tool") {
        toolCount++;
        if (toolCount > 4 && e.tokens > 45) e.tokens = 45;
      }
    }
    const ctxNow = activeEntries.reduce((n, e) => n + e.tokens, 0);
    peakContext = Math.max(peakContext, ctxNow);
    cumulativeTokens += ctxNow;
    turns++;
  };

  const startOut = hook("SessionStart", { source: "startup" });
  if (startOut?.additionalContext) recordTurn(startOut.additionalContext, "prompt");

  for (const step of def.steps) {
    switch (step.kind) {
      case "prompt": {
        const out = hook("UserPromptSubmit", { prompt: step.text });
        const seen = [step.text, out?.additionalContext].filter(Boolean).join("\n");
        recordTurn(seen, "prompt");
        break;
      }
      case "read": {
        if (step.ranges?.length || arm === "dynamic") {
          const res = await callTool(
            daemon.ctx,
            daemon.jobs,
            "sieve_read",
            {
              path: step.path,
              ...(step.intent ? { intent: step.intent } : {}),
              ...(step.ranges ? { ranges: step.ranges } : {}),
              ...(step.full ? { full: true } : {}),
            },
            proj,
          );
          recordTurn(res.content, "read");
          postCompactEvidence.push(res.content);
          break;
        }
        const pre = hook("PreToolUse", { tool_name: "Read", tool_input: { file_path: step.path } });
        if (pre?.permissionDecision === "deny" && pre.permissionDecisionReason) {
          recordTurn(pre.permissionDecisionReason, "read");
          // Static arm expands via sieve_read on outline declines when searching for symbol
          const r = await callTool(
            daemon.ctx,
            daemon.jobs,
            "sieve_read",
            {
              path: step.path,
              ...(step.intent ? { intent: step.intent } : {}),
              ...(step.ranges ? { ranges: step.ranges } : {}),
            },
            proj,
          );
          recordTurn(r.content, "read");
          postCompactEvidence.push(r.content);
          expansions++;
        } else {
          const text = readFileSync(join(proj, step.path), "utf8");
          const totalLines = text.split("\n").length;
          const post = hook("PostToolUse", {
            tool_name: "Read",
            tool_input: { file_path: step.path },
            tool_response: { file: { content: text, startLine: 1, numLines: totalLines, totalLines } },
          });
          recordTurn([text, post?.additionalContext].filter(Boolean).join("\n"), "read");
        }
        break;
      }
      case "bash": {
        const res = runShell(step.command, proj);
        const bytes = Buffer.byteLength(res.stdout, "utf8");
        const toolInput = {
          command: step.command,
          ...(step.description ? { description: step.description } : {}),
        };
        let toolResp: Record<string, unknown>;
        if (bytes > CLAUDE_CODE_CUT_BYTES) {
          const pstFile = join(toolResultsDir, `r_${++pstSeq}.txt`);
          writeFileSync(pstFile, res.stdout);
          toolResp = {
            stdout: preview2K(res.stdout),
            stderr: "",
            interrupted: false,
            is_error: res.isError,
            persistedOutputPath: pstFile,
            persistedOutputSize: bytes,
          };
        } else {
          toolResp = {
            stdout: res.stdout,
            stderr: "",
            interrupted: false,
            is_error: res.isError,
          };
        }
        const post = hook("PostToolUse", {
          tool_name: "Bash",
          tool_input: toolInput,
          tool_response: toolResp,
        });
        const updated = post?.updatedToolOutput as { stdout?: string } | undefined;
        const rawShown = typeof updated?.stdout === "string" ? updated.stdout : (toolResp.stdout as string);
        const shown =
          bytes > CLAUDE_CODE_CUT_BYTES && Buffer.byteLength(rawShown, "utf8") > PREVIEW_WINDOW
            ? `${preview2K(rawShown)}\n${CC_WRAPPER}`
            : rawShown;
        const seen = [shown, post?.additionalContext].filter(Boolean).join("\n");
        recordTurn(seen, "tool");
        postCompactEvidence.push(seen);

        // If any phase needle was dropped by folding/truncation, query via sieve_search/sieve_get (paying expansion cost!)
        const needed = (step.needles ?? []).filter((n) => !seen.includes(n));
        if (needed.length > 0) {
          await daemon.ctx.queue.drain();
          for (const needle of needed) {
            expansions++;
            const sr = await callTool(
              daemon.ctx,
              daemon.jobs,
              "sieve_search",
              { query: needle, scope: "session" },
              proj,
            );
            recordTurn(sr.content, "tool");
            postCompactEvidence.push(sr.content);
            const idMatch = /\b(s_[a-z2-7]{12})\b/.exec(sr.content);
            if (idMatch && !sr.content.includes(needle)) {
              const args: Record<string, unknown> = { id: idMatch[1]! };
              if (arm === "dynamic") args.lines = "1-80";
              const gr = await callTool(daemon.ctx, daemon.jobs, "sieve_get", args, proj);
              recordTurn(gr.content, "tool");
              postCompactEvidence.push(gr.content);
            }
          }
        }
        break;
      }
      case "edit": {
        const p = join(proj, step.path);
        const cur = readFileSync(p, "utf8");
        writeFileSync(p, cur.replace(step.find, step.replace));
        const post = hook("PostToolUse", {
          tool_name: "Edit",
          tool_input: { file_path: step.path },
          tool_response: { ok: true },
        });
        recordTurn([`Edited ${step.path}`, post?.additionalContext].filter(Boolean).join("\n"), "tool");
        break;
      }
      case "compact": {
        hook("Stop", {});
        await daemon.ctx.queue.drain();
        hook("PreCompact", { trigger: "manual" });
        const startCompact = hook("SessionStart", { source: "compact" });
        const stateBlock = startCompact?.additionalContext ?? "";
        activeEntries.length = 0;
        postCompactEvidence = [];
        if (stateBlock) {
          recordTurn(stateBlock, "prompt");
          postCompactEvidence.push(stateBlock);
        }
        break;
      }
      case "recall_synthesis": {
        const promptOut = hook("UserPromptSubmit", { prompt: step.prompt });
        const promptSeen = [step.prompt, promptOut?.additionalContext].filter(Boolean).join("\n");
        recordTurn(promptSeen, "prompt");
        postCompactEvidence.push(promptSeen);

        const resume = await callTool(daemon.ctx, daemon.jobs, "sieve_resume", {}, proj);
        recordTurn(resume.content, "tool");
        postCompactEvidence.push(resume.content);

        await daemon.ctx.queue.drain();
        for (const q of step.queries) {
          const sr = await callTool(
            daemon.ctx,
            daemon.jobs,
            "sieve_search",
            { query: q, scope: "session" },
            proj,
          );
          recordTurn(sr.content, "tool");
          postCompactEvidence.push(sr.content);
          const idMatch = /\b(s_[a-z2-7]{12})\b/.exec(sr.content);
          if (idMatch && !sr.content.includes(q)) {
            const args: Record<string, unknown> = { id: idMatch[1]! };
            if (arm === "dynamic") args.lines = "1-80";
            const gr = await callTool(daemon.ctx, daemon.jobs, "sieve_get", args, proj);
            recordTurn(gr.content, "tool");
            postCompactEvidence.push(gr.content);
          }
        }
        break;
      }
    }
  }

  const evidenceText = postCompactEvidence.join("\n");
  const missingChecks = def.check.filter((tok) => !evidenceText.includes(tok));
  const foundChecks = def.check.length - missingChecks.length;
  const savedPct =
    baselineTokens > 0 ? Number(((1 - cumulativeTokens / baselineTokens) * 100).toFixed(1)) : 0;

  return {
    arm,
    tokensWithout: baselineTokens,
    tokensWith: cumulativeTokens,
    netTokens,
    savedPct,
    peakContext,
    postCompactionRecallPct: Math.round((foundChecks / def.check.length) * 100),
    foundChecks,
    totalChecks: def.check.length,
    missingChecks,
    p95HookLatencyMs: p95(latencies),
    turns,
    expansions,
  };
}

export const DEFAULT_TRAINED_SCALES: Record<string, number> = {
  prose: 1.5,
  logs: 1.25,
};

export async function runLongReplay(
  opts: { scenarios?: string[]; budgetScales?: Record<string, number> } = {},
): Promise<LongReplayReport> {
  const tasks = loadLongTasks();
  const chosen = opts.scenarios?.length ? opts.scenarios : [...LONG_SCENARIOS];
  const budgetScales = opts.budgetScales ?? DEFAULT_TRAINED_SCALES;

  const baseItems: Array<{ name: string; def: ScenarioDef; baseline: ScenarioArmMetrics }> = [];
  const workTmp = mkdtempSync(join(tmpdir(), "sv-base-all-"));
  try {
    for (const name of chosen) {
      const def = scenarioSteps(name, tasks);
      const baseline = simulateBaseline(name, def, workTmp);
      baseItems.push({ name, def, baseline });
    }
  } finally {
    rmSync(workTmp, { recursive: true, force: true });
  }

  const armInputs = baseItems.map((it) => ({
    name: it.name,
    def: it.def,
    baselineTokens: it.baseline.tokensWithout,
  }));
  const staticMap = await simulateSieveArm("static", armInputs, {});
  const dynamicMap = await simulateSieveArm("dynamic", armInputs, budgetScales);

  const scenarios: ScenarioReplayResult[] = baseItems.map(({ name, def, baseline }) => ({
    scenario: name,
    turns: baseline.turns,
    compactions: def.steps.filter((s) => s.kind === "compact").length,
    baseline,
    static: staticMap.get(name)!,
    dynamic: dynamicMap.get(name)!,
  }));

  const tokensWithout = scenarios.reduce((n, s) => n + s.baseline.tokensWithout, 0);
  const tokensWithStatic = scenarios.reduce((n, s) => n + s.static.tokensWith, 0);
  const tokensWithDynamic = scenarios.reduce((n, s) => n + s.dynamic.tokensWith, 0);
  const savedStaticPct = Number(((1 - tokensWithStatic / Math.max(1, tokensWithout)) * 100).toFixed(1));
  const savedDynamicPct = Number(((1 - tokensWithDynamic / Math.max(1, tokensWithout)) * 100).toFixed(1));

  const peakBaseline = Math.max(...scenarios.map((s) => s.baseline.peakContext));
  const peakStatic = Math.max(...scenarios.map((s) => s.static.peakContext));
  const peakDynamic = Math.max(...scenarios.map((s) => s.dynamic.peakContext));

  const totalChecks = scenarios.reduce((n, s) => n + s.baseline.totalChecks, 0);
  const recallBaselinePct = Math.round(
    (scenarios.reduce((n, s) => n + s.baseline.foundChecks, 0) / Math.max(1, totalChecks)) * 100,
  );
  const recallStaticPct = Math.round(
    (scenarios.reduce((n, s) => n + s.static.foundChecks, 0) / Math.max(1, totalChecks)) * 100,
  );
  const recallDynamicPct = Math.round(
    (scenarios.reduce((n, s) => n + s.dynamic.foundChecks, 0) / Math.max(1, totalChecks)) * 100,
  );

  const p95HookLatencyMs = Math.max(...scenarios.map((s) => s.dynamic.p95HookLatencyMs));

  const failures: string[] = [];
  if (savedDynamicPct < 60) failures.push(`long-session context savings ${savedDynamicPct}% < 60% gate`);
  if (recallDynamicPct < 100) {
    const missed = scenarios.flatMap((s) => s.dynamic.missingChecks.map((m) => `${s.scenario}:${m}`));
    failures.push(`post-compaction recall ${recallDynamicPct}% < 100% gate (${missed.join(", ")})`);
  }

  return {
    scenarios,
    aggregate: {
      tokensWithout,
      tokensWithStatic,
      tokensWithDynamic,
      savedStaticPct,
      savedDynamicPct,
      peakBaseline,
      peakStatic,
      peakDynamic,
      recallBaselinePct,
      recallStaticPct,
      recallDynamicPct,
      p95HookLatencyMs,
    },
    passed: failures.length === 0,
    failures,
    budgetScales,
  };
}

export function renderLongReplay(r: LongReplayReport): string {
  const lines = [
    "## Long-Session Trajectory Replay (CC 2.1.335 Baseline vs Sieve Static vs Sieve Dynamic+Trained)\n",
    "| scenario | turns | compacts | without (CC) | static | dynamic | saved (dyn) | peak ctx (CC / static / dyn) | recall % (CC / static / dyn) | p95 hook ms |",
    "|---|---:|---:|---:|---:|---:|---:|---|---|---:|",
  ];
  for (const s of r.scenarios) {
    lines.push(
      `| ${s.scenario} | ${s.turns} | ${s.compactions} | ${s.baseline.tokensWithout.toLocaleString()} | ${s.static.tokensWith.toLocaleString()} | ${s.dynamic.tokensWith.toLocaleString()} | ${s.dynamic.savedPct}% | ${s.baseline.peakContext.toLocaleString()} / ${s.static.peakContext.toLocaleString()} / ${s.dynamic.peakContext.toLocaleString()} | ${s.baseline.postCompactionRecallPct}% / ${s.static.postCompactionRecallPct}% / ${s.dynamic.postCompactionRecallPct}% | ${s.dynamic.p95HookLatencyMs} |`,
    );
  }
  const a = r.aggregate;
  lines.push(
    `| **aggregate** | — | — | **${a.tokensWithout.toLocaleString()}** | **${a.tokensWithStatic.toLocaleString()}** (${a.savedStaticPct}%) | **${a.tokensWithDynamic.toLocaleString()}** | **${a.savedDynamicPct}%** | **${a.peakBaseline.toLocaleString()} / ${a.peakStatic.toLocaleString()} / ${a.peakDynamic.toLocaleString()}** | **${a.recallBaselinePct}% / ${a.recallStaticPct}% / ${a.recallDynamicPct}%** | **${a.p95HookLatencyMs}** |`,
    "",
    `Gate (>= 60% savings, 100% post-compaction recall): ${r.passed ? "pass" : `FAIL (${r.failures.join("; ")})`}`,
  );
  return lines.join("\n");
}
