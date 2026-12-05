# Held-out tasks: written before any tuning, run once at the end. Multi-step, one checkable answer each.
import os, sys, json, random
task, d = sys.argv[1], sys.argv[2]
os.makedirs(d, exist_ok=True)
rnd = random.Random(7)
def w(p, s, x=False):
    full = os.path.join(d, p); os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, "w").write(s)
    if x: os.chmod(full, 0o755)
if task == "build":
    warn = [f"src/mod{i % 23}/unit{i}.c:{10 + i % 90}:5: warning: unused variable 'tmp{i}' [-Wunused-variable]" for i in range(260)]
    warn.insert(201, "src/net/client.c:214:12: error: use of undeclared identifier 'retryBudget'")
    w("build.log", "\n".join(warn) + "\n1 error generated.\n")
    w("build.sh", "#!/bin/sh\ncat \"$(dirname \"$0\")/build.log\"\nexit 1\n", True)
    src = [f"/* line {i} */ int pad{i} = {i};" for i in range(1, 300)]
    src[213] = "  total += retryBudget * backoff_ms;"
    w("src/net/client.c", "\n".join(src) + "\n")
elif task == "correlate":
    api = [f"10:{i // 60:02d}:{i % 60:02d} api status=200 req=r{rnd.randrange(10**8):08d} path=/v1/items/{i}" for i in range(230)]
    api.insert(150, "10:02:30 api status=502 req=r40417733 path=/v1/checkout")
    w("api.log", "\n".join(api) + "\n")
    wk = [f"10:{i // 60:02d}:{i % 60:02d} worker job=job-{1000 + i} handled req=r{rnd.randrange(10**8):08d} ok" for i in range(230)]
    wk.insert(97, "10:02:31 worker job=job-5521 handled req=r40417733 timeout upstream")
    w("worker.log", "\n".join(wk) + "\n")
elif task == "fixrerun":
    w("src/calc.ts", "// pricing\nexport const DISCOUNT = 0; // percent\nexport const price = (p: number) => p * (100 - DISCOUNT) / 100;\n")
    w("test.sh", """#!/bin/sh
cd "$(dirname "$0")"
d=$(sed -n 's/^export const DISCOUNT = \\([0-9]*\\);.*/\\1/p' src/calc.ts)
i=0; pass=0
while [ $i -lt 300 ]; do
  if [ $i -eq 157 ] && [ "$d" != "10" ]; then echo "FAIL src/calc.test.ts > applies the 10 percent discount: expected 90, got $((100 - d))"; else echo "PASS src/case$i.test.ts > scenario $i holds"; pass=$((pass+1)); fi
  i=$((i+1))
done
echo "$pass passed, $((300 - pass)) failed"
""", True)
elif task == "deps":
    lic = ["MIT", "Apache-2.0", "BSD-3-Clause", "ISC"]
    pk = [{"name": f"pkg-{i:03d}", "version": f"{rnd.randint(0,4)}.{rnd.randint(0,20)}.{rnd.randint(0,9)}", "license": rnd.choice(lic)} for i in range(160)]
    pk[118] = {"name": "ledger-math", "version": "5.2.0", "license": "GPL-3.0"}
    w("deps.json", json.dumps(pk, indent=2))
    for i in range(30):
        w(f"src/area{i}/index.ts", f"import {{ a }} from 'pkg-{i * 5:03d}';\nimport {{ b }} from 'pkg-{i * 5 + 1:03d}';\nexport const v{i} = a + b;\n")
    w("src/billing/invoice.ts", "import { round } from 'ledger-math';\nexport const total = (x: number) => round(x);\n")
elif task == "pytest_traceback":
    w("src/quota.ts", "export const MAX_BURST = 50; // wrong: tests expect 100\nexport const RETENTION_FLAG = false;\n")
    w("pytest.sh", """#!/bin/sh
cd "$(dirname "$0")"
b=$(sed -n 's/^export const MAX_BURST = \\([0-9]*\\);.*/\\1/p' src/quota.ts)
echo "collected 220 items"
i=0
while [ $i -lt 218 ]; do
  echo "tests/test_suite_$((i % 19)).py::test_variant_$i PASSED"
  i=$((i+1))
done
if [ "$b" = "100" ]; then
  echo "tests/test_quota.py::test_burst_cap PASSED"
else
  echo "FAILED tests/test_quota.py::test_burst_cap - AssertionError: expected 100 got $b"
fi
echo "FAILED tests/test_audit.py::test_audit_retention - RuntimeError: external policy locked"
echo "=========================== short test summary info ============================"
if [ "$b" = "100" ]; then echo "219 passed, 1 failed in 1.12s"; exit 1; else echo "218 passed, 2 failed in 1.14s"; exit 1; fi
""", True)
elif task == "api_outlier":
    events = [{"seq": i, "region": "us-east", "status": 200, "ms": 14 + (i % 9)} for i in range(220)]
    events[164] = {"seq": 164, "region": "eu-west", "status": 503, "tenant_id": "acme-77", "error": "upstream burst exhausted"}
    w("events.json", json.dumps(events, indent=2))
    w("events.sh", "#!/bin/sh\ncat \"$(dirname \"$0\")/events.json\"\n", True)
    tenants = {f"tenant-{i:03d}": {"burst": 100 + (i % 50), "tier": "std"} for i in range(420)}
    tenants["acme-77"] = {"burst": 420, "tier": "enterprise"}
    w("config/tenants.json", json.dumps(tenants, indent=2))
elif task == "lint_cascade":
    lines = [f"src/features/f{i % 25}.ts:{10 + (i % 80)}:3: warning [prefer-const]: let x{i} is never reassigned" for i in range(240)]
    lines.insert(142, "src/auth/verify.ts:44:7: error [no-undef-session]: 'sessionNonce' is used before declaration")
    lines.insert(198, "src/auth/verify.ts:91:5: error [unreachable-fallback]: statement after return is unreachable")
    w("lint.log", "\n".join(lines) + "\n\nFound 240 warnings and 2 errors.\n")
    w("lint.sh", "#!/bin/sh\ncat \"$(dirname \"$0\")/lint.log\"\nexit 1\n", True)
elif task == "refactor_symbol":
    pad_top = "\n".join(f"export function padTop{i}(n: number): number {{ return n + {i}; }}" for i in range(280))
    target_fn = "export function checkBurstLimit(active: number, windowSeconds = 30): number {\n  return active * windowSeconds;\n}\n"
    pad_bot = "\n".join(f"export function padBot{i}(n: number): number {{ return n + {i}; }}" for i in range(280))
    w("src/engine/rate_limiter.ts", f"{pad_top}\n{target_fn}\n{pad_bot}\n")
    w("unit.sh", """#!/bin/sh
cd "$(dirname "$0")"
if grep -q "windowSeconds = 60" src/engine/rate_limiter.ts; then
  echo "PASS all 120 limiter checks"
  echo "OK_LIMITER_60"
  exit 0
fi
echo "FAIL checkBurstLimit: expected windowSeconds = 60"
exit 1
""", True)
elif task == "multi_log_chain":
    edge = [f"2026-12-05T10:{i // 60:02d}:{i % 60:02d}Z status=200 trace_id=tr-{i:06d}" for i in range(260)]
    edge[173] = "2026-12-05T10:02:53Z status=402 trace_id=tr-994021 path=/v2/charge"
    auth = [f"2026-12-05T10:02:00Z verify trace_id=tr-{i:06d} acct_id=acct-{1000 + i}" for i in range(260)]
    auth[88] = "2026-12-05T10:02:53Z verify trace_id=tr-994021 acct_id=acct-7719 tier=pro"
    stl = [f"2026-12-05T10:03:00Z settled acct_id=acct-{1000 + i} invoice_id=inv-{10000 + i}" for i in range(260)]
    stl[211] = "2026-12-05T10:03:04Z failed acct_id=acct-7719 invoice_id=inv-98412 reason=card_declined"
    w("edge.log", "\n".join(edge) + "\n")
    w("auth.log", "\n".join(auth) + "\n")
    w("settlement.log", "\n".join(stl) + "\n")
elif task == "migration_rollback":
    w("config/migrations.toml", "timeout_ms = 5000\nstrict_lock = false\n")
    w("migrate.sh", """#!/bin/sh
cd "$(dirname "$0")"
strict=$(sed -n 's/^strict_lock = \\(.*\\)/\\1/p' config/migrations.toml)
i=1
while [ $i -le 284 ]; do
  echo "2026-12-05 migrate: step_${i} applied ok"
  i=$((i+1))
done
if [ "$strict" = "true" ]; then
  echo "2026-12-05 migrate: 20261128_shards applied ok"
  echo "Applied 285 steps."
  exit 0
fi
echo "2026-12-05 migrate: ERROR 20261128_shards checksum blocked: set strict_lock = true in config/migrations.toml"
exit 1
""", True)
