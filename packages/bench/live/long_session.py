#!/usr/bin/env python3 -I
"""Long-session (30+ turn) paired live benchmark with mid-session compaction (/compact).

Drives multi-phase Claude Code sessions via `--resume` in a neutral environment (user plugins off)
for baseline vs Sieve arms, recording per-phase cost, cache creation/read tokens, turn counts,
peak & post-compaction context size, and post-compaction recall correctness.

Usage:
  long_session.py --arms baseline,sieve --reps 3 --model haiku --out /tmp/long.jsonl [--dry-run]
"""
import argparse
import json
import os
import shutil
import subprocess
import sys

S = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(S, "..", "..", ".."))
EVENTS = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PreCompact",
    "SubagentStart",
    "Stop",
    "SessionEnd",
]
TOOL_EVENTS = {"PreToolUse", "PostToolUse", "PostToolUseFailure"}


def setup_settings(user_settings_path: str) -> tuple[str, str]:
    os.makedirs("/tmp/svl", exist_ok=True)
    off = {}
    try:
        if os.path.exists(user_settings_path):
            user = json.load(open(user_settings_path))
            off = {k: False for k, v in (user.get("enabledPlugins") or {}).items() if v}
    except (OSError, ValueError):
        pass
    neutral = "/tmp/svl/neutral.json"
    with open(neutral, "w") as f:
        json.dump({"enabledPlugins": off}, f)
    with_sieve = "/tmp/svl/sieve.json"
    hooks = {}
    for ev in EVENTS:
        entry = {"hooks": [{"type": "command", "command": f"{REPO}/dist/sieve-hook claude-code {ev}", "timeout": 5}]}
        if ev in TOOL_EVENTS:
            entry = {"matcher": "*", **entry}
        hooks[ev] = [entry]
    with open(with_sieve, "w") as f:
        json.dump({"enabledPlugins": off, "hooks": hooks}, f)
    return neutral, with_sieve


def capture_sieve_json(bin_path: str, subcmd: list[str], cwd: str, env: dict[str, str]) -> object:
    try:
        proc = subprocess.run([bin_path, *subcmd], cwd=cwd, env=env, capture_output=True, text=True, timeout=15)
        if proc.returncode == 0 and proc.stdout.strip():
            try:
                return json.loads(proc.stdout)
            except ValueError:
                return {"raw": proc.stdout.strip()[:500]}
        return {
            "returncode": proc.returncode,
            "stderr": proc.stderr.strip()[:300],
            "stdout": proc.stdout.strip()[:300],
        }
    except Exception as exc:
        return {"error": str(exc)}


def run_one(
    task_name: str,
    task_spec: dict,
    arm: str,
    rep: int,
    model: str,
    max_budget: float,
    neutral_path: str,
    sieve_path: str,
    dry_run: bool,
) -> dict:
    rid = f"long-{task_name}-{arm}-{rep}"
    base = f"/tmp/svl/{rid}"
    proj, home = f"{base}/p", f"{base}/h"
    shutil.rmtree(base, ignore_errors=True)
    os.makedirs(home, exist_ok=True)
    subprocess.run([sys.executable, os.path.join(S, "make_long.py"), task_name, proj], check=True)
    subprocess.run(["git", "init", "-q", proj], check=True)

    env = dict(os.environ, SIEVE_HOME=home)
    tools = "Bash,Read,Grep,Glob,Edit"
    mcp_args: list[str] = []
    if arm == "sieve":
        mcp = f"{base}/mcp.json"
        with open(mcp, "w") as f:
            json.dump(
                {
                    "mcpServers": {
                        "sieve": {
                            "type": "stdio",
                            "command": f"{REPO}/dist/sieve",
                            "args": ["mcp"],
                            "env": {"SIEVE_HOME": home, "SIEVE_BIN": f"{REPO}/dist/sieve"},
                        }
                    }
                },
                f,
            )
        mcp_args = ["--mcp-config", mcp]
        tools += (
            ",mcp__sieve__sieve_get,mcp__sieve__sieve_search,mcp__sieve__sieve_read,"
            "mcp__sieve__sieve_run,mcp__sieve__sieve_batch,mcp__sieve__sieve_resume,mcp__sieve__sieve_recall"
        )
        env.update(SIEVE_BIN=f"{REPO}/dist/sieve", SIEVE_HOOK_TIMEOUT_MS="3000")
    else:
        env.update(SIEVE_BIN="/nonexistent")

    session_id = None
    phase_logs = []
    total_cost = 0.0
    total_turns = 0
    total_input = 0
    total_cache_create = 0
    total_cache_read = 0
    total_output = 0
    peak_ctx = 0
    final_ctx = 0
    compactions = 0
    final_answer = ""

    for phase in task_spec["phases"]:
        cmd = [
            "claude",
            "-p",
            phase["prompt"],
            "--model",
            model,
            "--strict-mcp-config",
            "--setting-sources",
            "project,local",
            "--settings",
            sieve_path if arm == "sieve" else neutral_path,
            "--output-format",
            "stream-json",
            "--verbose",
            "--max-budget-usd",
            str(max_budget),
            "--allowedTools",
            tools,
            *mcp_args,
        ]
        if session_id:
            cmd += ["--resume", session_id]

        if dry_run:
            phase_logs.append({"name": phase["name"], "compact": bool(phase.get("compact")), "cmd": cmd})
            session_id = session_id or f"dry-{rid}"
            if phase.get("compact"):
                compactions += 1
            continue

        proc = subprocess.run(cmd, cwd=proj, env=env, capture_output=True, text=True, timeout=600)
        seq = []
        phase_ctx = 0
        result_evt = None
        for line in proc.stdout.splitlines():
            try:
                evt = json.loads(line)
            except Exception:
                continue
            if evt.get("session_id") and not session_id:
                session_id = evt["session_id"]
            if evt.get("type") == "assistant":
                m = evt.get("message") or {}
                u = m.get("usage") or {}
                phase_ctx = (
                    u.get("input_tokens", 0)
                    + u.get("cache_read_input_tokens", 0)
                    + u.get("cache_creation_input_tokens", 0)
                )
                peak_ctx = max(peak_ctx, phase_ctx)
                for c in m.get("content") or []:
                    if c.get("type") == "tool_use":
                        inp = c.get("input") or {}
                        arg = inp.get("command") or inp.get("file_path") or inp.get("path") or inp.get("query") or inp.get("id") or ""
                        seq.append(f"{c['name']}:{str(arg)[:60]}")
            elif evt.get("type") == "result":
                result_evt = evt

        if not result_evt:
            sieve_telemetry = None
            if arm == "sieve":
                sieve_telemetry = {
                    "status": capture_sieve_json(f"{REPO}/dist/sieve", ["status", "--json"], proj, env),
                    "calibrate": capture_sieve_json(f"{REPO}/dist/sieve", ["calibrate", "--json"], proj, env),
                }
                subprocess.run([f"{REPO}/dist/sieve", "daemon", "stop"], env=env, capture_output=True)
            err_row = {
                "id": rid,
                "task": task_name,
                "arm": arm,
                "rep": rep,
                "error": f"phase {phase['name']}: {(proc.stderr or proc.stdout)[-300:]}",
                "phases": phase_logs,
            }
            if sieve_telemetry is not None:
                err_row["sieve_telemetry"] = sieve_telemetry
            return err_row

        if phase.get("compact"):
            compactions += 1
        u = result_evt.get("usage") or {}
        p_cost = result_evt.get("total_cost_usd") or 0.0
        p_turns = result_evt.get("num_turns") or 0
        total_cost += p_cost
        total_turns += p_turns
        total_input += u.get("input_tokens", 0)
        total_cache_create += u.get("cache_creation_input_tokens", 0)
        total_cache_read += u.get("cache_read_input_tokens", 0)
        total_output += u.get("output_tokens", 0)
        final_ctx = phase_ctx or final_ctx
        final_answer = result_evt.get("result") or ""
        phase_logs.append(
            {
                "name": phase["name"],
                "compact": bool(phase.get("compact")),
                "turns": p_turns,
                "cost": p_cost,
                "ctx": phase_ctx,
                "tools": seq,
            }
        )

    sieve_telemetry = None
    if arm == "sieve" and not dry_run:
        sieve_telemetry = {
            "status": capture_sieve_json(f"{REPO}/dist/sieve", ["status", "--json"], proj, env),
            "calibrate": capture_sieve_json(f"{REPO}/dist/sieve", ["calibrate", "--json"], proj, env),
        }
        subprocess.run([f"{REPO}/dist/sieve", "daemon", "stop"], env=env, capture_output=True)

    if dry_run:
        return {
            "id": rid,
            "task": task_name,
            "arm": arm,
            "rep": rep,
            "model": model,
            "dry_run": True,
            "compactions": compactions,
            "phase_count": len(phase_logs),
            "repo": proj,
        }

    ok = all(tok in final_answer for tok in task_spec["check"])
    row = {
        "id": rid,
        "task": task_name,
        "arm": arm,
        "rep": rep,
        "model": model,
        "success": ok,
        "cost": round(total_cost, 6),
        "turns": total_turns,
        "compactions": compactions,
        "peak_ctx": peak_ctx,
        "final_ctx": final_ctx,
        "input_tokens": total_input,
        "cache_create": total_cache_create,
        "uncached": total_input + total_cache_create,
        "cache_read": total_cache_read,
        "output": total_output,
        "phases": phase_logs,
        "answer": final_answer[:400],
    }
    if sieve_telemetry is not None:
        row["sieve_telemetry"] = sieve_telemetry
    return row


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--arms", default="baseline,sieve")
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--model", default="haiku")
    ap.add_argument("--max-budget-usd", type=float, default=1.5)
    ap.add_argument("--tasks", default="")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    tasks = json.load(open(os.path.join(S, "tasks_long.json")))
    if a.tasks:
        wanted = set(a.tasks.split(","))
        tasks = {k: v for k, v in tasks.items() if k in wanted}
    neutral, with_sieve = setup_settings(os.path.expanduser("~/.claude/settings.json"))

    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w") as out_f:
        for r in range(a.reps):
            for t_name, t_spec in tasks.items():
                for arm in a.arms.split(","):
                    row = run_one(t_name, t_spec, arm, r, a.model, a.max_budget_usd, neutral, with_sieve, a.dry_run)
                    out_f.write(json.dumps(row) + "\n")
                    out_f.flush()
                    tag = "DRY-RUN" if row.get("dry_run") else ("ok" if row.get("success") else ("ERROR" if "error" in row else "WRONG"))
                    print(f"{row['id']} {tag}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
