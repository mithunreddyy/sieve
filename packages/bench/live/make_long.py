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
else:
    raise SystemExit(f"Unknown long-session task: {task}")
