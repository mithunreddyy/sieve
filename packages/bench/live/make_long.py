#!/usr/bin/env python3 -I
"""Materializes deterministic multi-phase repositories for long-session (30+ turn) compaction benchmarks."""
import json
import os
import random
import sys

task, d = sys.argv[1], sys.argv[2]
os.makedirs(d, exist_ok=True)
rnd = random.Random(101)


def w(p: str, s: str, x: bool = False) -> None:
    full = os.path.join(d, p)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "w") as f:
        f.write(s)
    if x:
        os.chmod(full, 0o755)


if task == "incident_compaction":
    mesh = [
        f"2026-12-05T11:{i // 60:02d}:{i % 60:02d}Z mesh INFO status=200 route=/v1/orders trace_id=tr-{100000 + i} lat={12 + (i % 9)}ms"
        for i in range(280)
    ]
    mesh[214] = (
        "2026-12-05T11:03:34Z mesh ERROR status=503 route=/v2/settle trace_id=tr-881922 msg=upstream_drain"
    )
    w("mesh.log", "\n".join(mesh) + "\n")

    ev = [
        {"idx": i, "svc": f"pool-{i % 6}", "status": "ok", "ms": 15 + (i % 8)}
        for i in range(240)
    ]
    ev[177] = {
        "idx": 177,
        "svc": "settlement-pool",
        "status": "failed",
        "fault_code": "ERR_POOL_DRN",
        "ms": 18400,
    }
    w("events.json", json.dumps(ev, indent=2))

    workers = ["shard_id,region,active,queued,health"] + [
        f"shard-{i:02d},us-east-1a,12,{i % 3},healthy" for i in range(1, 310)
    ]
    workers[230] = "shard-09,eu-west-3b,0,480,degraded"
    w("workers.csv", "\n".join(workers) + "\n")

    audit = [
        f"2026-12-05T11:10:{i % 60:02d}Z AUDIT node_id=us-east-1a op=renew ok seq={i}"
        for i in range(300)
    ]
    audit[244] = (
        "2026-12-05T11:14:04Z AUDIT node_id=eu-west-3b op=drain FAILED reason=lock_starvation"
    )
    w("audit_trail.log", "\n".join(audit) + "\n")

    pad_s_top = "\n".join(
        f"export function schedHelper{i}(x: number): number {{ return x + {i}; }}"
        for i in range(290)
    )
    sched_fn = (
        "export function dispatchBatch(items: string[]) {\n"
        "  const maxConcurrent = 1; // BUG: must be 8\n"
        "  return { maxConcurrent, count: items.length };\n"
        "}\n"
    )
    pad_s_bot = "\n".join(
        f"export function schedTail{i}(x: number): number {{ return x * 2 + {i}; }}"
        for i in range(240)
    )
    w("src/engine/scheduler.ts", f"{pad_s_top}\n{sched_fn}\n{pad_s_bot}\n")

    pad_l_top = "\n".join(
        f"export function limitHelper{i}(v: number): number {{ return v - {i}; }}"
        for i in range(280)
    )
    limit_fn = (
        "export function applyShardBurst(base: number) {\n"
        "  const burstMultiplier = 1; // BUG: must be 4\n"
        "  return base * burstMultiplier;\n"
        "}\n"
    )
    pad_l_bot = "\n".join(
        f"export function limitTail{i}(v: number): number {{ return v + {i}; }}"
        for i in range(220)
    )
    w("src/engine/limiter.ts", f"{pad_l_top}\n{limit_fn}\n{pad_l_bot}\n")

    w("config/timeout.toml", "connect_ms = 200\ndrain_ms = 500\n")

    w(
        "verify_part1.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 180 ]; do
  echo "PASS sched/case_${i}.test.ts ok ($((i % 9 + 2)) ms)"
  i=$((i+1))
done
if grep -q "maxConcurrent = 8" src/engine/scheduler.ts; then
  echo "PART1_SCHEDULER_OK"
  exit 0
fi
echo "FAIL dispatchBatch: maxConcurrent must be 8"
exit 1
""",
        True,
    )

    w(
        "build_stage.sh",
        """#!/bin/sh
i=1
while [ $i -le 220 ]; do
  echo "src/engine/gen_${i}.ts:12:4: warning TS6133: '_unused${i}' is declared but its value is never read."
  i=$((i+1))
done
echo "Build completed with 220 non-fatal warnings and 0 errors."
exit 0
""",
        True,
    )

    w(
        "verify_all.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 237 ]; do
  echo "PASS suite/spec_${i}.test.ts ok"
  i=$((i+1))
done
ok=1
if ! grep -q "maxConcurrent = 8" src/engine/scheduler.ts; then echo "FAIL scheduler"; ok=0; fi
if ! grep -q "burstMultiplier = 4" src/engine/limiter.ts; then echo "FAIL limiter"; ok=0; fi
if ! grep -q "drain_ms = 2500" config/timeout.toml; then echo "FAIL timeout.toml"; ok=0; fi
if [ "$ok" = "1" ]; then
  echo "ALL_240_CHECKS_PASSED"
  exit 0
fi
exit 1
""",
        True,
    )

elif task == "monorepo_migration":
    deps = {
        f"pkg-internal-{i:03d}": {
            "version": f"1.{i % 12}.0",
            "status": "active",
            "sha": f"sha256-{rnd.randrange(10**8):08x}",
        }
        for i in range(210)
    }
    deps["vault-core"] = {
        "version": "4.12.0",
        "status": "DEPRECATED_MIGRATE",
        "target_pkg": "vault-core@4.12.0",
    }
    w("packages.lock.json", json.dumps(deps, indent=2))

    deprec = [
        f"2026-12-05 INFO compat check step_{i} clean" for i in range(250)
    ]
    deprec[192] = (
        "2026-12-05 ERROR migration block table=ledger_entries_v2 code=MIG_CHK_77 dep=vault-core@4.12.0"
    )
    w("deprecations.log", "\n".join(deprec) + "\n")

    audit = [
        f"2026-12-05 INDEX verify idx_std_{i} present on table_std_{i % 10}"
        for i in range(260)
    ]
    audit[205] = (
        "2026-12-05 ERROR missing composite index idx_ledger_tenant on ledger_entries_v2"
    )
    w("schema_audit.log", "\n".join(audit) + "\n")

    pad_r = "\n".join(
        f"export function routeStub{i}(p: string): string {{ return p + '_{i}'; }}"
        for i in range(280)
    )
    r_fn = (
        "export function routeVersionHeader(reqVersion: string) {\n"
        "  const legacyV1 = true; // BUG: must be false\n"
        "  return { reqVersion, legacyV1 };\n"
        "}\n"
    )
    w("src/core/router.ts", f"{pad_r}\n{r_fn}\n")

    pad_st = "\n".join(
        f"export function storeStub{i}(id: number): number {{ return id + {i}; }}"
        for i in range(280)
    )
    st_fn = (
        "export function enforceStrictMigration() {\n"
        "  const strictMode = false; // BUG: must be true\n"
        "  return strictMode;\n"
        "}\n"
    )
    w("src/core/storage.ts", f"{pad_st}\n{st_fn}\n")
    w("config/migration.json", json.dumps({"batchSize": 50, "table": "ledger_entries_v2"}, indent=2) + "\n")

    w(
        "check_stage.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 190 ]; do
  echo "PASS router/case_${i}.ts ok"
  i=$((i+1))
done
if grep -q "legacyV1 = false" src/core/router.ts; then
  echo "STAGE_ROUTER_OK"
  exit 0
fi
echo "FAIL router: legacyV1 must be false"
exit 1
""",
        True,
    )

    w(
        "check_all.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 177 ]; do
  echo "PASS monorepo/spec_${i}.ts ok"
  i=$((i+1))
done
ok=1
if ! grep -q "legacyV1 = false" src/core/router.ts; then echo "FAIL router"; ok=0; fi
if ! grep -q "strictMode = true" src/core/storage.ts; then echo "FAIL storage"; ok=0; fi
if ! grep -q '"batchSize": 500' config/migration.json; then echo "FAIL migration.json"; ok=0; fi
if [ "$ok" = "1" ]; then
  echo "MIGRATION_180_GREEN"
  exit 0
fi
exit 1
""",
        True,
    )

elif task == "ts_workspace_refactor":
    pad_c_top = "\n".join(
        f"export interface WorkspaceMetricContract{i} {{ id: string; count: number; seq_{i}: number; }}"
        for i in range(260)
    )
    contract_core = (
        "export interface SettlementQuoteContract {\n"
        "  quoteId: string;\n"
        "  settlementWindowSec: 120;\n"
        "  idempotencyScope: \"tenant\";\n"
        "  retryCap: number;\n"
        "}\n"
    )
    pad_c_bot = "\n".join(
        f"export type WorkspaceAlias{i} = WorkspaceMetricContract{i} & {{ active: boolean }};"
        for i in range(180)
    )
    w("src/types/contracts.ts", f"{pad_c_top}\n{contract_core}\n{pad_c_bot}\n")

    pad_l_top = "\n".join(
        f"export function ledgerComputeHelper{i}(amount: number): number {{ return amount + {i} * 2; }}"
        for i in range(280)
    )
    ledger_fn = (
        "export function computeSettlementQuote(quoteId: string): SettlementQuoteContract {\n"
        "  const settlementWindowSec = 30; // BUG: must be 120\n"
        "  const idempotencyScope = \"global\"; // BUG: must be \"tenant\"\n"
        "  return { quoteId, settlementWindowSec: settlementWindowSec as 120, idempotencyScope: idempotencyScope as \"tenant\", retryCap: 5 };\n"
        "}\n"
    )
    pad_l_bot = "\n".join(
        f"export function ledgerTailHelper{i}(amount: number): number {{ return amount - {i}; }}"
        for i in range(220)
    )
    w(
        "src/services/ledger.ts",
        f'import type {{ SettlementQuoteContract }} from "../types/contracts";\n{pad_l_top}\n{ledger_fn}\n{pad_l_bot}\n',
    )

    pad_d_top = "\n".join(
        f"export function dispatchRouteStub{i}(shard: string): string {{ return `${{shard}}_lane_{i}`; }}"
        for i in range(270)
    )
    disp_fn = (
        "export function dispatchSettlement(quoteId: string) {\n"
        "  const quote = computeSettlementQuote(quoteId);\n"
        "  const retryCap = 2; // BUG: must be 5\n"
        "  return { ...quote, retryCap };\n"
        "}\n"
    )
    pad_d_bot = "\n".join(
        f"export function dispatchTailStub{i}(v: number): number {{ return v + {i}; }}"
        for i in range(210)
    )
    w(
        "src/services/dispatcher.ts",
        f'import {{ computeSettlementQuote }} from "./ledger";\nimport type {{ SettlementQuoteContract }} from "../types/contracts";\n{pad_d_top}\n{disp_fn}\n{pad_d_bot}\n',
    )

    doc_sections = [
        f"## Section {i}: Workspace Standardization\nAll TypeScript services follow strict contract boundaries and modular dependency isolation for revision {i}.\n"
        for i in range(160)
    ]
    doc_sections[118] = (
        "## Section 118: Settlement Idempotency Mandate\n"
        "Rule ID: CONSTRAINT_IDEMPOTENCY_TENANT_V3\n"
        "SettlementQuoteContract requires settlementWindowSec = 120, idempotencyScope = \"tenant\", and retryCap = 5.\n"
    )
    w("docs/architecture_constraints.md", "\n".join(doc_sections) + "\n")

    w(
        "tsc_check.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 190 ]; do
  echo "src/services/gen_${i}.ts:18:7: warning TS6133: '_unusedVar${i}' is declared but never read."
  i=$((i+1))
done
ok=1
if ! grep -q "settlementWindowSec = 120" src/services/ledger.ts; then
  echo "src/services/ledger.ts(283,9): error TS2322: settlementWindowSec must equal 120."
  ok=0
fi
if ! grep -q 'idempotencyScope = "tenant"' src/services/ledger.ts; then
  echo "src/services/ledger.ts(284,9): error TS2322: Type '\"global\"' is not assignable to type '\"tenant\"'."
  ok=0
fi
if [ "$ok" = "1" ]; then
  echo "TSC_WORKSPACE_CLEAN"
  exit 0
fi
exit 1
""",
        True,
    )

    w(
        "vitest_suite.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 217 ]; do
  echo "PASS tests/workspace/case_${i}.test.ts (3 tests) $((i % 8 + 1))ms"
  i=$((i+1))
done
ok=1
if ! grep -q "settlementWindowSec = 120" src/services/ledger.ts; then echo "FAIL ledger_window: expected 120"; ok=0; fi
if ! grep -q 'idempotencyScope = "tenant"' src/services/ledger.ts; then echo "FAIL idempotency_scope: expected tenant"; ok=0; fi
if ! grep -q "retryCap = 5" src/services/dispatcher.ts; then echo "FAIL retry_cap: expected 5"; ok=0; fi
if [ "$ok" = "1" ]; then
  echo "VITEST_220_GREEN"
  exit 0
fi
exit 1
""",
        True,
    )

elif task == "log_forensics_chain":
    # >60 KB NDJSON
    ndjson = [
        json.dumps(
            {
                "ts": f"2026-12-05T14:{i // 60:02d}:{i % 60:02d}Z",
                "svc": "edge-gateway",
                "level": "info",
                "status": 200,
                "route": f"/v2/quotes/{i % 25}",
                "trace_id": f"tr-{300000 + i}",
                "lat_ms": 14 + (i % 11),
                "note": "standard clearing telemetry frame nominal",
            }
        )
        for i in range(460)
    ]
    ndjson[342] = json.dumps(
        {
            "ts": "2026-12-05T14:05:42Z",
            "svc": "edge-gateway",
            "level": "error",
            "status": 502,
            "route": "/v3/clearing",
            "trace_id": "tr-994120",
            "lat_ms": 19200,
            "msg": "upstream_shard_timeout",
        }
    )
    w("logs/gateway.ndjson", "\n".join(ndjson) + "\n")

    # >45 KB stacktrace log
    stack_blocks = [
        "\n".join(
            [
                f"2026-12-05T14:{i // 60:02d}:{i % 60:02d}Z WARN retryable socket stall trace_id=tr-{300000 + i} session_id=sess-{10000 + i:06x} shard_id=shard-{(i % 12) + 1:02d}",
                "    at TransportStream.onWrite (node:internal/streams/writable:441:12)",
                "    at ClearingRouter.dispatchFrame (src/cluster/router.ts:118:19)",
                "    at QuorumChannel.sendBatch (src/cluster/quorum.ts:204:11)",
                "    at PoolWorker.tick (src/cluster/worker.ts:88:7)",
                "    at async RuntimeLoop.step (src/cluster/runtime.ts:52:5)",
            ]
        )
        for i in range(115)
    ]
    stack_blocks[82] = "\n".join(
        [
            "2026-12-05T14:05:42Z ERROR quorum panic trace_id=tr-994120 session_id=sess-44819a shard_id=shard-17 code=ERR_RING_QUORUM",
            "    at RingConsensus.verifyRingQuorum (src/cluster/ring.ts:294:15)",
            "    at ClearingRouter.dispatchFrame (src/cluster/router.ts:118:19)",
            "    at QuorumChannel.sendBatch (src/cluster/quorum.ts:204:11)",
            "    at PoolWorker.tick (src/cluster/worker.ts:88:7)",
        ]
    )
    w("logs/stacktraces.log", "\n".join(stack_blocks) + "\n")

    # >25 KB CSV metrics
    csv_rows = ["shard_id,region,cpu_pct,p99_ms,err_rate,state,window_tag"] + [
        f"shard-{(i % 16) + 1:02d},us-west-2a,{32 + (i % 20)}.{(i % 9)},{24 + (i % 15)},0.001,HEALTHY,clearing_window_{i:04d}"
        for i in range(470)
    ]
    csv_rows[318] = "shard-17,ap-southeast-1a,99.4,19200,0.840,CRITICAL,clearing_window_0318"
    w("metrics/cluster.csv", "\n".join(csv_rows) + "\n")

    # >30 KB JSON snapshot
    snap = {
        f"shard-{i:02d}": {
            "region": "us-west-2a",
            "bad_commit": "00000000",
            "rollback_target": "00000000",
            "owner_team": "platform-edge",
            "active_commit": f"a1b2{i:04x}",
            "build_tag": f"rel-2026.12.{i:03d}",
        }
        for i in range(1, 240)
    }
    snap["shard-17"] = {
        "region": "ap-southeast-1a",
        "bad_commit": "c8f39a1b",
        "rollback_target": "c8f39a00",
        "owner_team": "clearing-core",
        "active_commit": "c8f39a1b",
        "build_tag": "rel-2026.12.fault",
    }
    w("snapshots/deploy_state.json", json.dumps(snap, indent=2))

    pad_ring = "\n".join(
        f"export function ringHelper{i}(node: number): number {{ return node ^ {i}; }}"
        for i in range(280)
    )
    ring_fn = (
        "export function verifyRingQuorum(acks: number) {\n"
        "  const quorumAckThreshold = 1; // BUG: must be 3\n"
        "  return acks >= quorumAckThreshold;\n"
        "}\n"
    )
    w("src/cluster/ring.ts", f"{pad_ring}\n{ring_fn}\n")
    w("config/clearing.toml", "max_inflight = 8\nquorum_timeout_ms = 200\n")

    w(
        "forensics_verify.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 207 ]; do
  echo "PASS cluster/forensics_${i}.spec.ts ok"
  i=$((i+1))
done
ok=1
if ! grep -q "quorumAckThreshold = 3" src/cluster/ring.ts; then echo "FAIL ring quorumAckThreshold must be 3"; ok=0; fi
if ! grep -q "max_inflight = 64" config/clearing.toml; then echo "FAIL max_inflight must be 64"; ok=0; fi
if ! grep -q "quorum_timeout_ms = 1500" config/clearing.toml; then echo "FAIL quorum_timeout_ms must be 1500"; ok=0; fi
if [ "$ok" = "1" ]; then
  echo "FORENSICS_210_VERIFIED"
  exit 0
fi
exit 1
""",
        True,
    )

elif task == "etl_pipeline_debug":
    pad_py_l = "\n".join(
        f"def loader_helper_{i}(x: int) -> int:\n    return x + {i}\n"
        for i in range(420)
    )
    loader_fn = (
        "def configure_partition_loader():\n"
        "    batch_chunk_size = 10  # BUG: must be 250\n"
        "    dedup_window_hours = 1  # BUG: must be 24\n"
        "    return {'batch_chunk_size': batch_chunk_size, 'dedup_window_hours': dedup_window_hours}\n"
    )
    w("src/etl/loader.py", f"{pad_py_l}\n{loader_fn}\n")

    pad_py_v = "\n".join(
        f"def validator_rule_{i}(val: str) -> bool:\n    return len(val) > {i % 5}\n"
        for i in range(420)
    )
    validator_fn = (
        "def validate_warehouse_batch():\n"
        "    strict_schema_check = False  # BUG: must be True\n"
        "    return strict_schema_check\n"
    )
    w("src/etl/validator.py", f"{pad_py_v}\n{validator_fn}\n")

    w(
        "migrations/0042_warehouse_partition.sql",
        "-- migration: 0042_warehouse_partition\n"
        "-- checksum: sha256-9a7b4c21e0ff\n"
        "CREATE TABLE warehouse_events_v4 (\n"
        "  event_id TEXT PRIMARY KEY,\n"
        "  partition_day DATE NOT NULL,\n"
        "  payload_json TEXT NOT NULL\n"
        ");\n",
    )

    w(
        "run_pytest.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
echo "============================= test session starts =============================="
i=1
while [ $i -le 224 ]; do
  echo "tests/test_etl_${i}.py::test_partition_stage_${i} PASSED"
  i=$((i+1))
done
if grep -q "batch_chunk_size = 250" src/etl/loader.py && grep -q "dedup_window_hours = 24" src/etl/loader.py; then
  echo "tests/test_etl_225.py::test_dedup_partition_window PASSED"
  echo "225 passed in 4.18s · PYTEST_ETL_OK"
  exit 0
fi
echo "tests/test_etl_225.py::test_dedup_partition_window FAILED"
echo "=================================== FAILURES ==================================="
echo "_________________________ test_dedup_partition_window __________________________"
echo "    def test_dedup_partition_window():"
echo "        cfg = configure_partition_loader()"
echo ">       assert cfg['batch_chunk_size'] == 250 and cfg['dedup_window_hours'] == 24"
echo "E       AssertionError: ERR_ETL_WINDOW_SKEW expected batch_chunk_size=250 dedup_window_hours=24"
echo "tests/test_etl_225.py:44: AssertionError"
echo "1 failed, 224 passed in 4.21s"
exit 1
""",
        True,
    )

    w(
        "run_lint.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 210 ]; do
  echo "src/etl/gen_stage_${i}.py:9:1: W503 line break before binary operator"
  i=$((i+1))
done
if grep -q "strict_schema_check = True" src/etl/validator.py; then
  echo "LINT_AND_SQL_OK"
  exit 0
fi
echo "src/etl/validator.py:242:5: E901 strict_schema_check must be True"
exit 1
""",
        True,
    )

    w(
        "verify_etl.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
./run_pytest.sh || exit 1
./run_lint.sh || exit 1
if ! grep -q "sha256-9a7b4c21e0ff" migrations/0042_warehouse_partition.sql; then
  echo "FAIL sql checksum"
  exit 1
fi
echo "ETL_ALL_225_GREEN"
exit 0
""",
        True,
    )

elif task == "runbook_rag_audit":
    boilerplate = (
        "Standard SRE Operational Readiness Clause: Services must expose `/healthz`, export Prometheus "
        "histograms on port 9090, rotate mTLS leaf certificates every 24 hours, and emit structured JSON "
        "audit logs to the regional collector pipeline before entering production traffic rotation.\n"
    )
    sections = [
        f"## Runbook Section {i:03d}: Regional Readiness & Compliance\n{boilerplate}\n{boilerplate}"
        for i in range(95)
    ]
    sections[62] = (
        "## Runbook Section 062: Production SLA & Failover Constants\n"
        "- SLA_P99_BUDGET_MS = 180\n"
        "- FAILOVER_QUORUM_MIN = 3\n"
        "- ESCALATION_QUEUE = \"sre-tier1-pager\"\n"
        "- HEARTBEAT_INTERVAL_MS = 1500\n"
    )
    w("docs/sre_runbook.md", "\n".join(sections) + "\n")

    dr_sections = [
        f"## DR Step {i:03d}: Failover Procedure\nVerify replica lag, drain regional ingress, and confirm checkpoint consistency across zones.\n"
        for i in range(140)
    ]
    dr_sections[98] = (
        "## DR Step 098: Recovery Point Objective\n"
        "RPO_MAX_SECONDS = 45\n"
    )
    w("docs/dr_playbook.md", "\n".join(dr_sections) + "\n")

    w(
        "config/staging.env",
        "ENV=staging\nP99_SLO_MS=900\nFAILOVER_QUORUM_MIN=1\nHEARTBEAT_INTERVAL_MS=5000\n",
    )
    w(
        "config/prod.env",
        "ENV=prod\nP99_SLO_MS=900\nFAILOVER_QUORUM_MIN=1\nHEARTBEAT_INTERVAL_MS=5000\n",
    )
    w(
        "config/prod_runtime.toml",
        "heartbeat_interval_ms = 5000\nfailover_quorum = 1\np99_budget_ms = 900\n",
    )

    w(
        "audit_drift.sh",
        """#!/bin/sh
cd "$(dirname "$0")"
i=1
while [ $i -le 192 ]; do
  echo "AUDIT key_${i} staging=ok prod=ok"
  i=$((i+1))
done
ok=1
if ! grep -q "P99_SLO_MS=180" config/prod.env; then echo "DRIFT prod.env P99_SLO_MS must be 180"; ok=0; fi
if ! grep -q "FAILOVER_QUORUM_MIN=3" config/prod.env; then echo "DRIFT prod.env FAILOVER_QUORUM_MIN must be 3"; ok=0; fi
if ! grep -q "HEARTBEAT_INTERVAL_MS=1500" config/prod.env; then echo "DRIFT prod.env HEARTBEAT_INTERVAL_MS must be 1500"; ok=0; fi
if ! grep -q "heartbeat_interval_ms = 1500" config/prod_runtime.toml; then echo "DRIFT prod_runtime.toml heartbeat_interval_ms must be 1500"; ok=0; fi
if ! grep -q "failover_quorum = 3" config/prod_runtime.toml; then echo "DRIFT prod_runtime.toml failover_quorum must be 3"; ok=0; fi
if ! grep -q "p99_budget_ms = 180" config/prod_runtime.toml; then echo "DRIFT prod_runtime.toml p99_budget_ms must be 180"; ok=0; fi
if [ "$ok" = "1" ]; then
  echo "DRIFT_AUDIT_195_CLEAN"
  exit 0
fi
exit 1
""",
        True,
    )
else:
    raise SystemExit(f"Unknown long-session task: {task}")
