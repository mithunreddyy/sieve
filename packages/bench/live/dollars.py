#!/usr/bin/env python3 -I
"""Paired cost report in dollars and percent. Usage: dollars.py RESULTS.jsonl [...]
Each task's runs are paired by repetition; the interval is a bootstrap over tasks x reps (10,000 resamples)."""
import json, random, statistics, sys, collections

for path in sys.argv[1:]:
    rows = [json.loads(l) for l in open(path)]
    err = [r for r in rows if "error" in r]
    rows = [r for r in rows if "error" not in r]
    by = collections.defaultdict(dict)
    for r in rows:
        by[(r["task"], r["rep"])][r["arm"]] = r
    pairs = [(v["baseline"], v["sieve"]) for v in by.values() if "baseline" in v and "sieve" in v]
    print(f"\n## {path.split('/')[-1]}: {len(pairs)} pairs, {len(err)} errored run(s)\n")
    print("| task | pairs | baseline $ (mean) | Sieve $ (mean) | saved $ per run | saved % | turns b/s | cache_create b/s | correct base · Sieve |")
    print("|---|---:|---:|---:|---:|---:|---|---|---|")
    tasks = sorted({b["task"] for b, _ in pairs})
    for t in tasks:
        p = [(b, s) for b, s in pairs if b["task"] == t]
        cb, cs = statistics.mean(b["cost"] for b, _ in p), statistics.mean(s["cost"] for _, s in p)
        tb_m, ts_m = statistics.mean(b["turns"] for b, _ in p), statistics.mean(s["turns"] for _, s in p)
        ccb = statistics.mean(b.get("cache_create", b.get("uncached", 0)) for b, _ in p)
        ccs = statistics.mean(s.get("cache_create", s.get("uncached", 0)) for _, s in p)
        ob, os_ = sum(b["success"] for b, _ in p), sum(s["success"] for _, s in p)
        print(f"| {t} | {len(p)} | ${cb:.5f} | ${cs:.5f} | ${cb - cs:+.5f} | {(1 - cs / cb) * 100:+.1f}% | {tb_m:.1f}/{ts_m:.1f} | {ccb:,.0f}/{ccs:,.0f} | {ob}/{len(p)} · {os_}/{len(p)} |")
    tb, ts = sum(b["cost"] for b, _ in pairs), sum(s["cost"] for _, s in pairs)
    ob = sum(b["success"] for b, _ in pairs)
    os_ = sum(s["success"] for _, s in pairs)
    print(f"| **all** | {len(pairs)} | ${tb:.4f} total | ${ts:.4f} total | **${tb - ts:+.4f}** | **{(1 - ts / tb) * 100:+.1f}%** | | | {ob}/{len(pairs)} · {os_}/{len(pairs)} |")
    random.seed(7)
    boots = []
    for _ in range(10_000):
        smp = [random.choice(pairs) for _ in pairs]
        boots.append(1 - sum(s["cost"] for _, s in smp) / sum(b["cost"] for b, _ in smp))
    boots.sort()
    print(f"\nSaved: {(1 - ts / tb) * 100:.1f}% (95% bootstrap interval {boots[250] * 100:.1f}% to {boots[9750] * 100:.1f}%), "
          f"${tb - ts:.4f} over {len(pairs)} paired runs, ${(tb - ts) / len(pairs):.5f} per run.")
    print(f"Spent on this set: ${tb + ts:.4f} ({len(pairs) * 2} runs).")
    if err:
        print("Errored: " + ", ".join(r["id"] for r in err))
