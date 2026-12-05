#!/usr/bin/env python3 -I
"""Paired report for 30+ turn long-session compaction benchmarks (long_session.py JSONL)."""
import collections
import json
import random
import statistics
import sys


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: report_long.py RESULTS.jsonl", file=sys.stderr)
        return 2
    rows = [json.loads(l) for l in open(sys.argv[1])]
    errs = [r for r in rows if "error" in r]
    rows = [r for r in rows if "error" not in r and not r.get("dry_run")]
    by = collections.defaultdict(dict)
    for r in rows:
        by[(r["task"], r["rep"])][r["arm"]] = r
    pairs = [(v["baseline"], v["sieve"]) for v in by.values() if "baseline" in v and "sieve" in v]
    if not pairs:
        print("No completed paired long-session runs yet.")
        return 0

    print(f"\n## Long-session paired report: {len(pairs)} pairs, {len(errs)} errored\n")
    print("| scenario | pairs | base $ | Sieve $ | saved % | turns b/s | compactions | peak ctx b/s | final ctx b/s | post-compact recall |")
    print("|---|---:|---:|---:|---:|---|---:|---|---|---|")
    tasks = sorted({b["task"] for b, _ in pairs})
    for t in tasks:
        p = [(b, s) for b, s in pairs if b["task"] == t]
        cb = statistics.mean(b["cost"] for b, _ in p)
        cs = statistics.mean(s["cost"] for _, s in p)
        tb = statistics.mean(b["turns"] for b, _ in p)
        ts = statistics.mean(s["turns"] for _, s in p)
        cmp = statistics.mean(s.get("compactions", 0) for _, s in p)
        pb = statistics.mean(b.get("peak_ctx", 0) for b, _ in p)
        ps = statistics.mean(s.get("peak_ctx", 0) for _, s in p)
        fb = statistics.mean(b.get("final_ctx", 0) for b, _ in p)
        fs = statistics.mean(s.get("final_ctx", 0) for _, s in p)
        ob = sum(b["success"] for b, _ in p)
        os_ = sum(s["success"] for _, s in p)
        print(
            f"| {t} | {len(p)} | ${cb:.4f} | ${cs:.4f} | {(1 - cs / cb) * 100:+.1f}% | "
            f"{tb:.1f}/{ts:.1f} | {cmp:.1f} | {pb:,.0f}/{ps:,.0f} | {fb:,.0f}/{fs:,.0f} | {ob}/{len(p)} · {os_}/{len(p)} |"
        )

    tot_b = sum(b["cost"] for b, _ in pairs)
    tot_s = sum(s["cost"] for _, s in pairs)
    random.seed(7)
    boots = []
    for _ in range(10_000):
        smp = [random.choice(pairs) for _ in pairs]
        boots.append(1 - sum(s["cost"] for _, s in smp) / sum(b["cost"] for b, _ in smp))
    boots.sort()
    print(
        f"\nTotal spent: ${tot_b + tot_s:.4f}. Saved: {(1 - tot_s / tot_b) * 100:.1f}% "
        f"(95% bootstrap CI {boots[250] * 100:.1f}% to {boots[9750] * 100:.1f}%)."
    )
    if errs:
        print("Errored: " + ", ".join(e["id"] for e in errs))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
