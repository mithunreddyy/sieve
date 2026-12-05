# Sieve

Sieve sits between a coding agent and its tools. When a tool returns a lot of output (a test run, a log, a large JSON response, a big file), Sieve archives the full output on your machine and hands the agent a short receipt instead: the errors, the parts that matter, and an id. The agent can expand that id at any time and get the original bytes back. Everything archived is searchable.

It runs locally: a per-user daemon (`sieved`), a small Go hook binary, and an MCP server. No network calls unless you turn them on. Apache-2.0.

**Status: pre-release.** There is no published binary yet. You build from source. Claude Code is the only agent it is used with day to day.

## Should you install it?

What it does well, measured on this repo's benchmarks (method and numbers below):

- Cuts the tokens of large tool output the agent sees by 54% across 35 real captured outputs, compared with what Claude Code shows on its own, without losing a fact Claude Code would have shown.
- Keeps every error line. Errors are cleaned of terminal codes, never cut.
- Gives the agent a way back: `sieve_get` returns the archived original exactly, so a receipt that drops something costs one more call, not lost data.
- Keeps working state across `/compact`: after compaction the agent gets a short block with the goal, open errors, decisions and pointers to archived evidence.

What it does not do, measured the same way:

- **On short tasks it barely changes your bill.** In paired live runs on Claude Code 2.1.335 with Haiku, Sieve saved 8.3% on the dev task set and 2.1% on the held-out set. The held-out figure is not distinguishable from zero (95% interval −4.9% to +9.2%). Some tasks cost more with Sieve because the agent took extra turns.
- The large savings measured on long sessions come from a replay with a modelled baseline, not from live paid runs. Treat them as an upper bound until a live long-session run confirms them.

Install it if your sessions produce a lot of tool output (long test suites, logs, big JSON, long-running work that hits compaction) and you want that output archived and searchable. Skip it if your sessions are short and your main goal is a lower bill.

Costs of running it: a daemon in the background (exits after 30 idle minutes by default), a `sieve` binary of 111 to 136 MB (mostly the embedded Bun runtime), and a SQLite archive under `~/.sieve` that grows until you purge it.

## Supported agents

| Agent | State |
|---|---|
| Claude Code | In daily use through hooks and MCP (plugin or `sieve setup`). Tool output is replaced by receipts. |
| Gemini CLI, Qwen Code, OpenCode, Cursor, Codex CLI, Copilot CLI | Preview. Adapters are built from each agent's source or docs and tested against replayed payloads. No real session has been recorded. On most of them the agent still receives full output; Sieve archives it and makes it searchable. |
| Zed, Goose and other MCP clients | MCP tools only, no hooks. |

The full matrix, with what each agent allows, is in [docs/support-matrix.md](docs/support-matrix.md).

Platforms: macOS is where it is developed and used. Linux builds and its bubblewrap sandbox have passed CI but are not used day to day. Windows has no daemon transport and no sandbox backend.

## Install (from source)

You need [Bun](https://bun.sh) 1.4+ and [Go](https://go.dev) 1.23+.

```sh
git clone https://github.com/mithunreddyy/sieve.git
cd sieve
bun install
bun run build                                        # dist/sieve and dist/sieve-hook

./dist/sieve setup --agents claude-code --dry-run    # shows every config change first
./dist/sieve setup --agents claude-code              # backs up settings, installs hooks and MCP
./dist/sieve doctor                                  # checks binaries, daemon, hooks, MCP, isolation
```

To remove it: `./dist/sieve setup --remove`, or restore the exact pre-setup files with `./dist/sieve setup --restore <backup-dir>`.

### As a Claude Code plugin

```sh
claude plugin marketplace add mithunreddyy/sieve
claude plugin install sieve@sieve
```

Then inside Claude Code run `/sieve:install --from <path-to-dist>` (there is no release to download yet), reconnect the MCP server with `/mcp`, and check with `/sieve:doctor`. If you used `sieve setup` before, run `sieve setup --remove --agents claude-code` first so the hooks are not registered twice.

## How it works

```text
Claude Code ──hook──▶ sieve-hook (Go) ──unix socket──▶ sieved ──▶ SQLite archive per project
     ▲                                                    │       (compressed blobs, FTS5, trigram)
     └────────────── receipt + optional note ◀────────────┘
Claude Code ──MCP───▶ sieve mcp (stdio) ──▶ sieved        11 tools: sieve_get, sieve_search, ...
```

1. A tool finishes. Claude Code calls the hook, which forwards the output to the daemon over a local socket.
2. The daemon masks secrets (`<secret:kind#N>`; raw secrets never reach the database), stores the output under an id that is the hash of its bytes, and only then decides whether to shorten it.
3. Output under 4 KB, or where shortening would save little, passes through unchanged.
4. A format-aware extractor writes the receipt: test runners and linters keep every failure; JSON keeps the schema, anomalies and samples; logs fold into templates with rare lines kept; unrecognised repetitive text folds by template. Large source files get an outline and the functions matching the request; a re-read reports `unchanged` or only the changed hunks.
5. The receipt depends only on the output bytes: no clocks, session ids or counters. That keeps prompt caches valid, and a test checks receipts are byte-identical across sessions.

If the daemon is down, slow, or errors, the hook exits 0 with empty output and the agent gets the original output. Sieve never blocks the agent.

Other parts, each with its own tests: **Guard** checks shell commands before they run (enforcing by default, with presets and per-rule tests); `sieve_run` runs commands in a Seatbelt (macOS) or bubblewrap (Linux) sandbox and states the isolation actually in force; **memory** stores project facts with trust levels and refuses credentials; an optional local **proxy** compacts older tool results in the request history.

### MCP tools

| Tool | What it does |
|---|---|
| `sieve_get` | Expand an archived result exactly (whole or a line range), or poll a background job. |
| `sieve_search` | Full-text and symbol search across everything archived or indexed. |
| `sieve_read` | Read a file: an outline for large files, `unchanged` or changed hunks on a re-read, all lines with `full: true`. |
| `sieve_run` | Run a command or script in the sandbox, with Guard checks and a receipt. |
| `sieve_batch` | Run several commands, archive all of them, return only the lines answering your queries. |
| `sieve_index` | Index folders, text, or (opt-in) HTTPS pages for search. |
| `sieve_resume` | The session state block after compaction, or one session-log row in full. |
| `sieve_remember` | Save a project or global fact. |
| `sieve_recall` | Look up saved facts; flags facts whose files changed. |
| `sieve_schema` | Full schema of a tool whose description the proxy trimmed. |
| `sieve_stats` | Archive size, net tokens saved after Sieve's own additions, hook latency, compactions. |

All 11 were exercised end to end through the MCP server in `packages/mcp/test/e2e.test.ts` (22 tests), including a background `sieve_run` job and `sieve_resume` after a real hook event.

## Results

All numbers below come from runs on 2026-12-05 against commit `d5c64b3` plus uncommitted changes (diff fingerprint `7f554222704b`), Claude Code 2.1.335, macOS. Token counts use the o200k_base tokenizer.

### Live paired runs (real Claude Code sessions, real cost)

Method: `packages/bench/live/bench.py` runs each task with `claude -p` twice, once without Sieve and once with Sieve's hooks, in fresh projects. Both arms load only project settings, so the user's own plugins and hooks are off in both. Five repetitions per task, Haiku. Cost is what Claude Code reports per run. The interval is a bootstrap over tasks and repetitions (`dollars.py`).

| Set | Pairs | Without Sieve | With Sieve | Saved | 95% interval | Correct (without / with) |
|---|---:|---:|---:|---:|---|---|
| Dev (6 tasks) | 30 | $0.0698 | $0.0640 | 8.3% | 3.9% to 13.1% | 30/30 · 30/30 |
| Held-out (10 tasks) | 50 | $0.1488 | $0.1457 | 2.1% | −4.9% to 9.2% | 50/50 · 50/50 |

Per task on the held-out set, the spread is wide: `build` cost 48% less with Sieve, while `refactor_symbol` cost 19% more and `lint_cascade` 14% more, both from extra turns (the Sieve arm took 227 turns in total against 207). Sieve did not change correctness on any task.

An earlier run of the same harness on the same Claude Code version, against an earlier state of the code, measured 1.7% (dev) and 1.1% (held-out), both within noise. The difference between the two runs is within the noise of the held-out set, so read these as "a small saving at best on short tasks". Runs on Claude Code 2.1.319 measured 33.2% and 7.3%. Claude Code's own handling of tool output improved between those versions, so the baseline is cheaper and there is less left for Sieve to save on short tasks. Raw results for every run are in `packages/bench/live/results/`.

Total spent on this run: $0.43 for 160 sessions.

### Offline benchmarks (no API calls)

| Benchmark | Result |
|---|---|
| Replay of 35 real captured tool outputs through the hook path | 49,865 → 23,125 tokens against what Claude Code alone shows (54% fewer). Facts lost: 2 with Claude Code alone, 1 with Sieve, 0 that Claude Code would have shown. |
| Outputs over 30 KB (Claude Code shows a 2 KB preview) | 13,396 → 3,807 tokens (72% fewer). Facts lost: 3 of 5 with Claude Code alone, 1 with Sieve. |
| Five output surfaces (logs, stack traces, JSON, tests, code) | 102,180 → 18,435 tokens (82% fewer), all facts kept. |
| First read of large source files | 146,793 → 15,563 tokens (89% fewer), 12 of 12 targets found. An agent that then needs the whole file pays the full cost plus the outline. |
| Archive search, 24 dev queries | hit@1 0.792, hit@5 0.958, MRR 0.865 |
| Archive search, 16 held-out queries | MRR 0.906 with tuned weights, 0.865 with defaults |
| Matching-lines ranking, 6 held-out cases | MRR 0.833 (tuned and default equal) |

### Long sessions (replay with a modelled baseline)

`bun run bench sessions` drives six scripted 30-turn sessions, each with one or two `/compact` boundaries, through a real daemon. The "without Sieve" side is a model of Claude Code 2.1.335's behaviour (2 KB previews over 30 KB, older results elided to stubs, a lossy summary at compaction), not a live session.

| | Without Sieve (modelled) | With Sieve |
|---|---:|---:|
| Cumulative context tokens, 6 sessions | 3,660,962 | 969,933 (73.5% fewer) |
| Facts recalled after compaction | 53% | 100% |
| Slowest hook p95 | | 11.06 ms |

These numbers depend on how well the model matches Claude Code. A live long-session harness exists (`packages/bench/live/long_session.py`) but has not been run for this release.

### Speed and tests

| Check | Result |
|---|---|
| Hook latency, Go shim, warm, small PreToolUse | p50 2.24 ms, p99 4.76 ms (300 calls) |
| Hook latency, 3.5 KB output with cross-call dedup | p99 23.54 ms |
| Hook latency, 600 KB output, archived with a 2 KB receipt | p99 12.99 ms |
| Release latency gate (warm p99 ≤ 30 ms, large ≤ 200 ms, under the 250 ms hook timeout) | pass |
| `bun test` | 1,191 pass, 0 fail, 83 files |
| `go test` and `go vet` (shim) | pass |
| Typecheck and Biome lint | pass |

## What has not been verified

- No agent other than Claude Code has had a recorded real session.
- Windows: no daemon transport, no sandbox.
- Linux: CI only.
- The cost benefit on long, compaction-heavy sessions has not been measured live.
- No signed or notarised release exists; `/sieve:install` has nothing to download until one is published.
- The proxy's cache-aware compaction is tested against a fake upstream only.

## Reproduce

```sh
bun run build && ./dist/sieve daemon stop
bun test
bun run bench all              # replay, compression, reads, latency gates
bun run bench sessions         # long-session replay
bun run bench search           # archive search
bun run bench train --out /tmp/train.json

# Live paired runs. These call the Claude API through `claude` and cost money (about $0.43 for both sets).
python3 -I packages/bench/live/bench.py --set dev --reps 5 --model haiku --out /tmp/dev.jsonl
python3 -I packages/bench/live/bench.py --set heldout --reps 5 --model haiku --out /tmp/heldout.jsonl
python3 -I packages/bench/live/dollars.py /tmp/dev.jsonl /tmp/heldout.jsonl

# Stored results for this README
python3 -I packages/bench/live/dollars.py packages/bench/live/results/*-cc2.1.335-r2.jsonl
```

## Day-to-day commands

- `sieve status`, `sieve stats`: what Sieve is doing and what it saved, net of its own additions.
- `sieve purge --session <id> | --project | --older-than <days> --yes`: delete archived data. Or set `[archive] retention_days` in `~/.sieve/config.toml`.
- `sieve calibrate`: per-extractor rate of `sieve_get` expansions; `--apply` relaxes budgets where receipts are expanded too often.
- Web indexing is off until you set `[fetch] enabled = true`; only public HTTPS addresses are allowed.

## More

- [DESIGN.md](DESIGN.md): protocol, schema, tool schemas, extractor contract, Guard rules.
- [PLAN.md](PLAN.md): what each slice shipped, known gaps, deviations.
- [docs/adr/](docs/adr/): architecture decision records.
- [SECURITY.md](SECURITY.md): secret masking and sandbox limits.
