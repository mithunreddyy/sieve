#!/usr/bin/env python3 -I
"""Paired report for 30+ turn long-session compaction benchmarks (long_session.py JSONL)."""
import collections
import json
import random
import statistics
import sys


def summarize_subset(subset: list[tuple[dict, dict]]) -> dict:
    if not subset:
        return {"n": 0}
    tot_b = sum(b["cost"] for b, _ in subset)
    tot_s = sum(s["cost"] for _, s in subset)
    pb = statistics.mean(b.get("peak_ctx", 0) for b, _ in subset)
    ps = statistics.mean(s.get("peak_ctx", 0) for _, s in subset)
    ccb = statistics.mean(b.get("cache_create", b.get("uncached", 0)) for b, _ in subset)
    ccs = statistics.mean(s.get("cache_create", s.get("uncached", 0)) for _, s in subset)
    ob = sum(b["success"] for b, _ in subset)
    os_ = sum(s["success"] for _, s in subset)
    random.seed(7)
    boots = []
    for _ in range(10_000):
        smp = [random.choice(subset) for _ in subset]
        bs = sum(b["cost"] for b, _ in smp)
        ss = sum(s["cost"] for _, s in smp)
        boots.append(1 - ss / bs if bs > 0 else 0.0)
    boots.sort()
    return {
        "n": len(subset),
        "tot_b": tot_b,
        "tot_s": tot_s,
        "saved_pct": (1 - tot_s / tot_b) * 100 if tot_b > 0 else 0.0,
        "ci_lo": boots[250] * 100,
        "ci_hi": boots[9750] * 100,
        "pb": pb,
        "ps": ps,
        "ccb": ccb,
        "ccs": ccs,
        "ob": ob,
        "os": os_,
    }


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
    print(
        "| scenario | pairs | base $ | Sieve $ | saved % | turns b/s | compactions | peak ctx b/s | final ctx b/s | post-compact recall |"
    )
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

    all_sum = summarize_subset(pairs)
    warm_pairs = [(b, s) for b, s in pairs if b.get("rep", 0) >= 1]
    warm_sum = summarize_subset(warm_pairs)

    print("\n### All pairs vs warm pairs (rep >= 1)\n")
    print("| subset | pairs | base $ | Sieve $ | saved % | 95% bootstrap CI | peak ctx b/s | cache_create b/s | post-compact recall |")
    print("|---|---:|---:|---:|---:|---|---|---|---|")
    for label, sm in [("all pairs", all_sum), ("warm pairs (rep >= 1)", warm_sum)]:
        if sm["n"] == 0:
            print(f"| {label} | 0 | — | — | — | — | — | — | — |")
        else:
            print(
                f"| {label} | {sm['n']} | ${sm['tot_b']:.4f} | ${sm['tot_s']:.4f} | {sm['saved_pct']:+.1f}% | "
                f"{sm['ci_lo']:.1f}% to {sm['ci_hi']:.1f}% | {sm['pb']:,.0f}/{sm['ps']:,.0f} | "
                f"{sm['ccb']:,.0f}/{sm['ccs']:,.0f} | {sm['ob']}/{sm['n']} · {sm['os']}/{sm['n']} |"
            )

    print(
        f"\nTotal spent: ${all_sum['tot_b'] + all_sum['tot_s']:.4f}. Saved: {all_sum['saved_pct']:.1f}% "
        f"(95% bootstrap CI {all_sum['ci_lo']:.1f}% to {all_sum['ci_hi']:.1f}%)."
    )
    if warm_sum["n"] > 0:
        print(
            f"Warm (rep >= 1): Saved {warm_sum['saved_pct']:.1f}% "
            f"(95% bootstrap CI {warm_sum['ci_lo']:.1f}% to {warm_sum['ci_hi']:.1f}%)."
        )
    if errs:
        print("Errored: " + ", ".join(e["id"] for e in errs))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
