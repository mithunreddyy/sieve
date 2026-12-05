#!/usr/bin/env python3 -I
"""Paired cost report in dollars and percent. Usage: dollars.py RESULTS.jsonl [...]
Each task's runs are paired by repetition; the interval is a bootstrap over tasks x reps (10,000 resamples)."""
import collections
import json
import random
import statistics
import sys


def summarize_subset(subset: list[tuple[dict, dict]]) -> dict:
    if not subset:
        return {"n": 0}
    tb = sum(b["cost"] for b, _ in subset)
    ts = sum(s["cost"] for _, s in subset)
    ob = sum(b["success"] for b, _ in subset)
    os_ = sum(s["success"] for _, s in subset)
    ccb = statistics.mean(b.get("cache_create", b.get("uncached", 0)) for b, _ in subset)
    ccs = statistics.mean(s.get("cache_create", s.get("uncached", 0)) for _, s in subset)
    random.seed(7)
    boots = []
    for _ in range(10_000):
        smp = [random.choice(subset) for _ in subset]
        b_sum = sum(b["cost"] for b, _ in smp)
        s_sum = sum(s["cost"] for _, s in smp)
        boots.append(1 - s_sum / b_sum if b_sum > 0 else 0.0)
    boots.sort()
    return {
        "n": len(subset),
        "tb": tb,
        "ts": ts,
        "saved_pct": (1 - ts / tb) * 100 if tb > 0 else 0.0,
        "ci_lo": boots[250] * 100,
        "ci_hi": boots[9750] * 100,
        "ob": ob,
        "os": os_,
        "ccb": ccb,
        "ccs": ccs,
    }


def main() -> int:
    for path in sys.argv[1:]:
        rows = [json.loads(l) for l in open(path)]
        err = [r for r in rows if "error" in r]
        rows = [r for r in rows if "error" not in r and not r.get("dry_run")]
        by = collections.defaultdict(dict)
        for r in rows:
            by[(r["task"], r["rep"])][r["arm"]] = r
        pairs = [(v["baseline"], v["sieve"]) for v in by.values() if "baseline" in v and "sieve" in v]
        print(f"\n## {path.split('/')[-1]}: {len(pairs)} pairs, {len(err)} errored run(s)\n")
        if not pairs:
            print("No completed paired runs.")
            continue
        print(
            "| task | pairs | baseline $ (mean) | Sieve $ (mean) | saved $ per run | saved % | turns b/s | cache_create b/s | correct base · Sieve |"
        )
        print("|---|---:|---:|---:|---:|---:|---|---|---|")
        tasks = sorted({b["task"] for b, _ in pairs})
        for t in tasks:
            p = [(b, s) for b, s in pairs if b["task"] == t]
            cb, cs = statistics.mean(b["cost"] for b, _ in p), statistics.mean(s["cost"] for _, s in p)
            tb_m, ts_m = statistics.mean(b["turns"] for b, _ in p), statistics.mean(s["turns"] for _, s in p)
            ccb = statistics.mean(b.get("cache_create", b.get("uncached", 0)) for b, _ in p)
            ccs = statistics.mean(s.get("cache_create", s.get("uncached", 0)) for _, s in p)
            ob, os_ = sum(b["success"] for b, _ in p), sum(s["success"] for _, s in p)
            print(
                f"| {t} | {len(p)} | ${cb:.5f} | ${cs:.5f} | ${cb - cs:+.5f} | {(1 - cs / cb) * 100:+.1f}% | "
                f"{tb_m:.1f}/{ts_m:.1f} | {ccb:,.0f}/{ccs:,.0f} | {ob}/{len(p)} · {os_}/{len(p)} |"
            )

        all_sum = summarize_subset(pairs)
        warm_pairs = [(b, s) for b, s in pairs if b.get("rep", 0) >= 1]
        warm_sum = summarize_subset(warm_pairs)

        print(
            f"| **all** | {all_sum['n']} | ${all_sum['tb']:.4f} total | ${all_sum['ts']:.4f} total | "
            f"**${all_sum['tb'] - all_sum['ts']:+.4f}** | **{all_sum['saved_pct']:+.1f}%** | | "
            f"{all_sum['ccb']:,.0f}/{all_sum['ccs']:,.0f} | {all_sum['ob']}/{all_sum['n']} · {all_sum['os']}/{all_sum['n']} |"
        )
        if warm_sum["n"] > 0:
            print(
                f"| **warm (rep >= 1)** | {warm_sum['n']} | ${warm_sum['tb']:.4f} total | ${warm_sum['ts']:.4f} total | "
                f"**${warm_sum['tb'] - warm_sum['ts']:+.4f}** | **{warm_sum['saved_pct']:+.1f}%** | | "
                f"{warm_sum['ccb']:,.0f}/{warm_sum['ccs']:,.0f} | {warm_sum['ob']}/{warm_sum['n']} · {warm_sum['os']}/{warm_sum['n']} |"
            )

        print("\n### All pairs vs warm pairs (rep >= 1)\n")
        print("| subset | pairs | baseline $ | Sieve $ | saved % | 95% bootstrap CI | cache_create b/s | correct base · Sieve |")
        print("|---|---:|---:|---:|---:|---|---|---|")
        for label, sm in [("all pairs", all_sum), ("warm pairs (rep >= 1)", warm_sum)]:
            if sm["n"] == 0:
                print(f"| {label} | 0 | — | — | — | — | — | — |")
            else:
                print(
                    f"| {label} | {sm['n']} | ${sm['tb']:.4f} | ${sm['ts']:.4f} | {sm['saved_pct']:+.1f}% | "
                    f"{sm['ci_lo']:.1f}% to {sm['ci_hi']:.1f}% | {sm['ccb']:,.0f}/{sm['ccs']:,.0f} | {sm['ob']}/{sm['n']} · {sm['os']}/{sm['n']} |"
                )

        print(
            f"\nSaved: {all_sum['saved_pct']:.1f}% (95% bootstrap interval {all_sum['ci_lo']:.1f}% to {all_sum['ci_hi']:.1f}%), "
            f"${all_sum['tb'] - all_sum['ts']:.4f} over {all_sum['n']} paired runs, ${(all_sum['tb'] - all_sum['ts']) / all_sum['n']:.5f} per run."
        )
        if warm_sum["n"] > 0:
            print(
                f"Warm (rep >= 1): {warm_sum['saved_pct']:.1f}% (95% bootstrap interval {warm_sum['ci_lo']:.1f}% to {warm_sum['ci_hi']:.1f}%), "
                f"${warm_sum['tb'] - warm_sum['ts']:.4f} over {warm_sum['n']} warm pairs."
            )
        print(f"Spent on this set: ${all_sum['tb'] + all_sum['ts']:.4f} ({all_sum['n'] * 2} runs).")
        if err:
            print("Errored: " + ", ".join(r["id"] for r in err))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
