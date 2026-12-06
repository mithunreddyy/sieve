<div align="center">
  <img src="assets/logo/concept-hex/sieve-hex-tile.svg" alt="Sieve logo" width="96" height="96" />
  <h1>Sieve</h1>
  <p><strong>Keep your AI coding agent focused by straining noisy tool output before it fills memory.</strong></p>
  <p>
    <a href="#the-5-second-explanation">How it works</a> ·
    <a href="#results-measured-on-this-machine">Results</a> ·
    <a href="#install-3-minutes">Install</a> ·
    <a href="#what-sieve-gives-your-agent-11-mcp-tools">11 Tools</a> ·
    <a href="#run-everything-yourself">Run Benchmarks</a>
  </p>
  <p>
    <code>Pre-release</code> ·
    <code>macOS (daily driver) & Linux (CI)</code> ·
    <code>Apache-2.0</code>
  </p>
</div>

---

## The 5-Second Explanation

Imagine draining pasta with a **kitchen strainer (a sieve)**: you keep the food and pour out the 3 liters of boiling water.

When an AI coding agent like **Claude Code** runs your tests, reads huge logs, or inspects big JSON responses, **all of that raw text dumps straight into the AI's short-term memory**. Passing test #1 through #2,999, repeated warnings, and boilerplate push out the actual rules and goals the agent was trying to follow—and cost tokens on every reply afterward.

**Sieve sits between your tools and your AI agent like a coat check:**

1. It **saves the full raw output locally** on your computer (so nothing is ever lost).
2. It hands the agent **only the parts that matter**—every error verbatim, folded counts of repetitive lines, schema + outliers for JSON, plus a **claim ticket** (like `s_q6krz4opguxq`).
3. If the agent ever needs the full output later, it hands in the ticket (`sieve_get`) and gets back every exact line.

```text
  Without Sieve                                 With Sieve

  Tool prints 3,000 lines                       Tool prints 3,000 lines
         │                                             │
         ▼                                             ▼
  All 38,010 tokens enter               1. Secrets masked (<secret:kind#1>)
  the AI's conversation                 2. Full text saved to ~/.sieve SQLite
  memory right away                     3. Short receipt sent to agent (~1 KB):
                                           · errors kept word-for-word
                                           · 2,999 repeats folded into 1 line
                                           · ticket id: s_q6krz4opguxq
                                                       │
                                                       ▼
                                           Need the original? sieve_get brings
                                           every exact byte back on demand
```

### Three Rules Sieve Never Breaks

| Guarantee | What it means in plain English |
|---|---|
| **Nothing is lost** | Sieve always writes the complete raw output to disk *before* summarizing it. (One deliberate safety exception: API keys and tokens are masked as `<secret:kind#N>` before storage.) |
| **Errors stay verbatim** | Real errors, tracebacks, and test failures are never truncated or rewritten. |
| **Fail-open & private** | If Sieve is off, busy, or crashes, the normal output passes straight through unchanged. Everything stays on your machine with zero cloud calls by default. |

---

## Wait—What Does Every Term Mean?

If you are new to AI coding tools, here is the jargon in plain English:

| Term | Everyday meaning |
|---|---|
| **Agent** | An AI helper (like Claude Code, Cursor, or Codex) that runs shell commands and edits code for you. |
| **Tokens** | How AI models measure reading & billing. Roughly 3–4 characters of English = 1 token. |
| **Context Window** | The AI's working notepad for the current chat. Once it fills up, the AI gets forgetful or triggers compaction. |
| **Compaction (`/compact`)** | When the notepad gets full, the AI writes a short summary and deletes older messages. Details often vanish—Sieve saves a structured session state block + search index so nothing vanishes. |
| **Hook** | A tiny 2 ms gatekeeper program that runs right before or after your AI executes a shell command or reads a file. |
| **MCP** | Model Context Protocol—a standard plug-in menu that gives AI agents extra built-in tools (Sieve adds 11). |
| **Daemon (`sieved`)** | Sieve's quiet background worker that indexes your outputs and shuts down on its own after 30 idle minutes. |

---

## See a Real Compression Example

A real test run printed **3,000 lines (128 KB / 38,010 tokens)**: 2,999 `PASS` lines and 1 failure in the middle.

Here is everything Claude Code received with Sieve enabled:

```text
[sieve s_q6krz4opguxq] 38,010 tokens (o200k_base), 3,000 lines
extractor: repeats · dropped: 2,999 lines folded into 1 repeating template
───
3,000 lines in 2 templates:
2999× PASS src/feature<n>/widget.test.ts (<n> ms) (L1–L3000)
L1501: FAIL src/feature1500/widget.test.ts ● TypeError: Cannot read properties of undefined (reading 'id')
───
Full output archived (128 KB). Expand: sieve_get {"id":"s_q6krz4opguxq"}, or a range: {"id":"s_q6krz4opguxq","lines":"a-b"}
Do not re-run the command to see more.
```

Every passing line collapsed into one count. Line `1501`'s exact failure stayed intact. Zero blind spots.

---

## Should You Use Sieve?

| Good fit if you… | Probably skip if you… |
|---|---|
| Run noisy test suites (`vitest`, `jest`, `pytest`, `go test`), long builds, or inspect big API JSON/logs. | Only run 1–2 turn quick questions where newer Claude Code already trims huge replies. |
| Have long 20–50+ turn debugging/refactoring sessions that hit `/compact`. | Use **Windows** (not supported today; macOS is daily-driven and Linux passes CI). |
| Want every command output & doc snippet searchable offline with zero API calls. | Only use an editor that blocks output replacement and only want default built-in tools. |

### Agent Support Matrix

| Agent | Integration level | What Sieve can do |
|---|---|---|
| **Claude Code** | **Live (daily driver)** | Full hook interception (`PostToolUse` output replacement + smart `Read` outlines), compaction recovery, and all 11 MCP tools. |
| **Gemini CLI, Qwen Code, OpenCode, Cursor, Codex CLI, Copilot CLI** | **Preview** | Event adapters & fuzz tests pass across all 7 runtimes; most only allow pre-tool hints/blocks or archival rather than post-tool output replacement. |
| **Zed, Goose, Kiro, MCP-only hosts** | **MCP tools only** | Full access to Sieve's 11 search, sandbox, batch, memory, and resume tools. |

---

## Results (Measured on This Machine)

Everything below is reported directly from measured test runs on Apple Silicon (Apple M4 Pro, Darwin 27.2.0, Bun 1.4.4). Both wins and losses are shown as measured.

### 1. Functional & Regression Suite (`bench suite`, Groups A–G)

Measured on **6 December 2026** against compiled `dist/sieve` and `dist/sieve-hook` in isolated temp workspaces (**3 runs per scenario**, median `[min–max]`): [2026-12-06-darwin-arm64.md](packages/bench/results/2026-12-06-darwin-arm64.md) · [raw JSON](packages/bench/results/2026-12-06-darwin-arm64.json).

*Run summary: `0` execution errors across 26 scenarios; `1` intermittent quality miss (`f-read-big-source` passed in `2/3` runs and passed whole in `1/3` before background Tree-sitter symbol outlining completed).*

| Group | What it verifies | Measured result |
|---|---|---|
| **A. Sandbox + Hook Compression** | `sieve_run` (`SIEVE_FILE`) & `PostToolUse` across Vitest, `tsc`, `npm --loglevel silly`, `git log`, GitHub JSON, Node HTML docs, 70 KB TS | `sieve_run`: **73%–100% saved** (`11.1 KB → 1.1 KB`, `150.4 KB → 0.7 KB`); Passive hook: **64%–99% saved** (`tsc` `3.8 KB` intentionally left untouched at `0%`) |
| **B. Knowledge Retrieval** | `sieve_index` + `sieve_search` over HTML docs, `git log --stat`, and fenced Markdown | **73%–93% fewer bytes** (`98.8 → 8.4 KB`, `34.7 → 9.4 KB`, `9.0 → 0.7 KB`), **100% queries hit** (`2/2`, `2/2`, `1/1`), **100% answer needles preserved** |
| **C. Batch Execution (`sieve_batch`)** | 5-command triage bundle vs 3-command tiny negative-margin control | Triage: **87.0 → 12.1 KB (`86%` saved)** in `1,978 ms`; Tiny control: **0.0 → 0.5 KB (`-2,595%`)** (overhead honestly exposed) |
| **D. Large Externalization** | Writing `120 KB` and `1 MB` seeded logs (`FIRSTMARK-7c1e` / `MIDMARK-52ab` / `LASTMARK-9f3a`) | `83.3 → 3.0 KB` (**96%**) and `703.3 → 3.0 KB` (**100%**); **`3/3` markers recovered** via `sieve_search` |
| **E. Compaction & Continuity** | Multi-step debugging trace + 40-output seeded long trace (`~1 MB`) through `PreCompact` → `SessionStart(compact)` → `UserPromptSubmit` | Debug: `49.8 → 20.3 KB` hooks, `0.8 KB` compact block; Long session: `996.6 → 269.8 KB` hooks, `0.6 KB` compact block, **recall `yes`** |
| **F. Hook Redirect Accuracy** | Large TS `Read` vs tiny `Read`; `60 KB Bash` dump vs tiny `git status` | Big Read: **`98.7 → 6.4 KB` (`93%`, median `yes`, `5.8 ms`)**; Small Read: `0%` (`no`); 60 KB Bash: **`30.1 → 10.9 KB` (`64%`, `yes`)**; Tiny Bash: `0%` (`no`) |
| **G. Adapter Latency & Scaling** | Warm `dist/sieve-hook` across 7 agents + 20 `sieve_search` queries over `+1,031.2 KB` corpus | Adapters: **`3.2 ms` (`cursor`) to `22.6 ms` (`codex`)**; `+1 MB` search: **`p50 2.0 ms`, `p95 2.9 ms`** |

<details>
<summary><strong>Full 26-scenario table from 2026-12-06-darwin-arm64.md</strong></summary>

- **A. Sandbox + Hook**: `vitest` `11.1→1.1 KB` (`90%`, hook `74%`) · `tsc` `3.8→1.0 KB` (`73%`, hook `0%`) · `npm` `37.2→0.5 KB` (`99%`, hook `93%`) · `git log` `30.1→0.6 KB` (`98%`, hook `64%`) · `github-issues` `150.4→0.7 KB` (`100%`, hook `90%`) · `node-docs` `98.8→0.5 KB` (`100%`, hook `88%`) · `70 KB TS` `98.7→0.3 KB` (`100%`, hook `99%`).
- **B. Retrieval**: `node-docs` `98.8→8.4 KB` (`91%`, `93 ms`) · `git log --stat` `34.7→9.4 KB` (`73%`, `89 ms`) · `fenced Markdown` `9.0→0.7 KB` (`93%`, `87 ms`).
- **C. Batch**: `5-cmd triage` `87.0→12.1 KB` (`86%`, `1,978 [1963-1996] ms`) · `tiny 3-cmd control` `0.0→0.5 KB` (`-2595%`, `1,788 [1771-1817] ms`).
- **D. Externalization**: `120 KB synth` `83.3→3.0 KB` (`96%`, `3/3`, `1,493 ms`) · `1 MB synth` `703.3→3.0 KB` (`100%`, `3/3`, `1,570 ms`).
- **E. Continuity**: `debug` `49.8→20.3 KB` (`0.8 KB` compact, recall `yes`) · `40-output long` `996.6→269.8 KB` (`0.6 KB` compact, recall `yes`).
- **F. Hook Redirect**: `big Read` `98.7→6.4 KB` (`93%`, `5.8 ms`) · `small Read` `0%` (`8.3 ms`) · `60 KB Bash` `30.1→10.9 KB` (`64%`, `27.2 ms`) · `tiny Bash` `0%` (`9.0 ms`).
- **G. Adapter Medians**: `claude-code` `3.5 ms` · `cursor` `3.2 ms` · `gemini-cli` `3.4 ms` · `qwen-code` `21.9 ms` · `copilot-cli` `22.2 ms` · `codex` `22.6 ms` · `opencode` `3.9 ms` · `+1 MB` `sieve_search` `p50 2.0 ms / p95 2.9 ms`.

</details>

---

### 2. Search Quality & Adversarial Safety (`bench probes`)

| Metric | Measured value |
|---|---|
| **Held-out search (`n = 16`)** | **`recall@5 = 0.938`** (`15/16`) · `MRR@10 = 0.50` · **`0` zero-hit queries** |
| **Latency with `+1,112,564 B` extra indexed** | **`p50 = 3.0 ms`** · **`p95 = 7.1 ms`** |
| **Adversarial FTS5 probes (`36` payloads × `2` scopes)** | **`0 / 72` crashes or errors** (`"`, `NEAR(...)`, `AND`/`OR`/`NOT`, `col:*`, `\u0000`, `SELECT * FROM chunks;`, etc.) |

---

### 3. Does It Cut Real Dollars in Short Live Claude Code Runs?

**Honest answer: marginally on noisy single tasks, inconsistent on very short 2-turn tasks.**

Measured with **real `claude -p` sessions** (Haiku, Claude Code `2.1.335`, 5 paired repetitions per task in clean temporary repos, total cost `$0.43` across 160 sessions; raw logs in [packages/bench/live/results/](packages/bench/live/results/)):

| Task set | Pairs | Without Sieve | With Sieve | Saved | 95% Bootstrap CI | Accuracy (off / with) |
|---|---:|---:|---:|---:|---|---|
| **Dev** (6 tuning tasks) | 30 | `$0.0698` | `$0.0640` | **+8.3%** | `3.9% to 13.1%` | `30/30 · 30/30` |
| **Held-out** (10 unseen tasks) | 50 | `$0.1488` | `$0.1457` | **+2.1%** | `−4.9% to 9.2%` | `50/50 · 50/50` |

> **Why short-task savings vary:** Newer Claude Code versions (`2.1.335`) already truncate outputs over `~20 KB` on their own, leaving much less head-to-head waste on 2-turn micro-tasks than older builds (which showed `33.2%` dev / `7.3%` held-out). On tasks where Sieve saved big noisy builds (`build`: **`+47.7%`**, `migration_rollback`: `+4.6%`, `deps`: `+3.8%`), cost dropped cleanly. On tiny tasks where the model made an extra lookup call (`refactor_symbol`: `−18.9%`, `lint_cascade`: `−14.4%`, `227` vs `207` total held-out steps), the extra turn outweighed raw savings. Answer accuracy stayed **`80/80` (`100%`)** across both arms.

---

### 4. Output Shrinking, 5-Surface Compression & 30-Turn Compaction Replay

These deterministic harnesses verify Sieve's algorithms offline without spending API dollars:

| Benchmark | What ran | Before → After | Saved | Accuracy / Gate |
|---|---|---:|---:|---|
| **Offline replay** (`bench replay`) | 35 real captures vs Claude Code alone | `49,865 → 23,125` tokens | **54%** | `0` facts lost that CC alone kept |
| **>30 KB captures** (`bench replay`) | Outputs where CC truncates to a 2 KB head | `13,396 → 3,807` tokens | **72%** | `1/5` lost with Sieve vs `3/5` lost without |
| **5-Surface suite** (`bench compress`) | JSON, CSV, NDJSON, stacks, RAG prose, code, proxy history | `102,180 → 18,435` tokens | **82%** | `0` missing facts |
| **Smart file reads** (`bench reads`) | First full read of 12 real `node_modules` libraries | `146,793 → 15,563` tokens | **89%** | `12/12` target symbols located |
| **Parameter training** (`bench train`) | Dev grid + conformal calibration (`[extract.budget_scales]`) | `MRR 0.906` (held-out) · `64.6%` held-out long | **64.6%** | `0` held-out fact losses (`logs=1.25`, `prose=1.5`) |
| **30-turn sessions** (`bench sessions`) | 6 scripted multi-compaction trajectories (vs simulated CC `2.1.335`) | `3,660,962 → 969,933` tokens | **73.5%** | **`100%` post-compaction recall** (vs `53%` baseline; `36.4%` static Sieve) |
| **Hook end-to-end** (`bench latency`) | Compiled Go shim `PreToolUse` / `PostToolUse` | `2.51 ms` warm · `10.0 ms` (60 KB) | — | `p99 5.26 ms` (limit `≤ 30 ms`), `p99 40.68 ms` at 250 KB (limit `≤ 200 ms`) |

> **Important caveat on long sessions:** The `73.5%` / `100% recall` 30-turn result replays deterministic multi-turn tool trajectories against the real daemon while comparing against a **simulated** Claude Code `2.1.335` context baseline—treat it as a modeled bound until multi-hour live `claude -p` API runs are executed ([long_session.py](packages/bench/live/long_session.py)).

---

### 5. Workspace Verification Status

- **Bun test suite (`bun test`)**: **`1,194 pass, 0 fail`** across **`84` files** (`34` snapshots, `4,504` assertions), including built-binary multi-adapter hook fuzz (`210` invocations across 7 agents) and 5-start MCP `initialize`/`tools/list` KV-cache prefix determinism.
- **Go suites**: `shim` (`0.60s`) and `helpers/linux-sandbox` (`0.33s`) both pass.
- **Static checks**: `biome check .` (`283` files, `0` errors) and `tsc --noEmit` (`0` errors).

---

## Install (3 Minutes)

**Prerequisites:** [Bun](https://bun.sh) `1.4+` and [Go](https://go.dev) `1.23+` on macOS or Linux.

```sh
# 1. Clone and build native binaries (creates dist/sieve and dist/sieve-hook)
git clone https://github.com/mithunreddyy/sieve.git
cd sieve
bun install
bun run build

# 2. Preview what setup changes in your Claude Code config
./dist/sieve setup --agents claude-code --dry-run

# 3. Install hooks + MCP server (your existing config is backed up first)
./dist/sieve setup --agents claude-code

# 4. Verify daemon, socket, and hook health
./dist/sieve doctor
```

<details>
<summary><strong>Prefer the Claude Code plugin or want to uninstall cleanly?</strong></summary>

```sh
# Install via Claude Code plugin marketplace (point at your local dist/ folder)
claude plugin marketplace add mithunreddyy/sieve
claude plugin install sieve@sieve
# Inside Claude Code:
# /sieve:install --from <path-to-your-sieve-dist-folder>
# /mcp   (reconnect sieve)
# /sieve:doctor

# Uninstall or restore exact backup anytime:
./dist/sieve setup --remove
./dist/sieve setup --restore <backup-folder>
```

</details>

### Handy Everyday Commands

| Command | Purpose |
|---|---|
| `sieve status` | Check daemon health, connected agents, and sandbox isolation mode. |
| `sieve stats` | See net tokens saved after subtracting Sieve's own injected receipts/pointers. |
| `sieve doctor` | Diagnose broken hooks, socket permissions, or missing binaries with copy-paste fixes. |
| `sieve calibrate --apply` | Run conformal risk calibration over your own archived outputs to tune budgets. |
| `sieve purge --older-than 30 --yes` | Reclaim disk space by pruning archives older than 30 days. |

---

## Architecture & How It Works Under the Hood

```text
  Agent CLI ──hook stdin──▶ sieve-hook (Go binary, ~2.5ms) ──Unix sock──▶ sieved (SQLite + FTS5 + Workers)
      ▲                                                                           │
      └─────────────── pure cache-safe receipt / smart outline ◀──────────────────┘

  Agent CLI ──MCP stdio───▶ sieve mcp ────────────────────────────────────▶ sieved (11 tools + Seatbelt sandbox)
```

1. **Hook Gate (`sieve-hook` in Go)**: Fast native binary finishes small calls in `~2.5 ms` so interactive sessions never stall; if `sieved` is down, it fails open immediately.
2. **Secret Redaction Before Persistence**: Credentials (`sk-...`, bearer tokens, AWS keys, connection strings) are scrubbed into deterministic `<secret:kind#N>` tokens *before* archival or extraction.
3. **Content-Addressed SQLite Archive**: Raw output is stored once under its hash (`s_<base32>`) and indexed asynchronously into FTS5 + symbol tables.
4. **Adaptive Compression Extractors**:
   - **Test runners (`vitest`, `jest`, `pytest`, `go test`, `bun test`, `cargo`, `rspec`, `playwright`)** & **linters (`tsc`, `eslint`, `biome`, `ruff`, `mypy`, `rustc`)**: errors kept 100% verbatim; duplicate failures collapsed cleanly; passing chatter counted.
   - **JSON / CSV / Logs**: Adaptive structural skimming + outlier preservation + repeating-template folding (`repeats` + cross-call `BlockIndex` deduplication).
   - **Large Source Files (`smartread`)**: Tree-sitter/outline index sends structure + request-matched symbol ranges on follow-up reads, or git-style hunks/unchanged notices on re-reads.
5. **Security & Isolation**:
   - **Guard**: Evaluates shell commands, paths, and URLs before execution (configurable `enforce` / `monitor` modes with hash-chained decision audit log).
   - **Sandbox**: `sieve_run` and `sieve_batch` isolate child scripts via macOS Seatbelt / Linux helpers (project-scoped writes, network disabled unless explicitly allowlisted, stripped env).

---

## What Sieve Gives Your Agent (11 MCP Tools)

| Tool | Plain-English Job |
|---|---|
| `sieve_get` | Redeem a receipt ticket (`id`) for the full archived text or a specific line range (`"120-180"`). |
| `sieve_search` | Hybrid BM25 + symbol + vector search across past outputs, files read, and indexed docs. |
| `sieve_read` | Read code smartly—outlines for large files, matching intent ranges, or diff hunks since last read. |
| `sieve_run` | Run Python, JS/TS, or shell analysis inside the sandbox (`SIEVE_FILE`) so raw data never enters context. |
| `sieve_batch` | Execute multiple shell checks in sequence and return only the snippets answering your queries. |
| `sieve_index` | Index local folders, raw text, or fetched docs (`.md` / clean text) into the local SQLite FTS5 store. |
| `sieve_resume` | Recover your session goal, open errors, edited files, decisions, and todos after `/compact`. |
| `sieve_remember` | Store durable repo facts/decisions across sessions (automatically refuses credentials). |
| `sieve_recall` | Query saved project memory with staleness & trust indicators. |
| `sieve_schema` | Fetch the full schema description if the optional HTTP proxy trimmed verbose tool definitions. |
| `sieve_stats` | Inspect token savings, hook p50/p99 latency, and compaction counts for the active session. |

---

## Run Everything Yourself

All offline functional suites, adversarial search probes, fuzz tests, and parameter trainers run free with zero API keys:

```sh
bun run build && ./dist/sieve daemon stop

bun test                                     # Full workspace suite (Go + Bun: fuzz, cache-safety, e2e, unit)
bun run bench suite --runs 3 --write         # 7-group functional benchmark suite (Groups A–G) -> JSON & Markdown
bun run bench probes                         # Held-out search recall + 36 adversarial FTS5 probes
bun run bench sessions                       # 30-turn multi-compaction replay across 6 domains
bun run bench train                          # Dev parameter training + leak-free held-out validation
bun run bench all                            # Replay + compress + smart-reads + calibrate + Go shim latency
```

Live `claude -p` cost comparisons make real Anthropic API calls (`--model haiku`, roughly `$0.43` for dev + held-out):

```sh
python3 -I packages/bench/live/bench.py --set dev --reps 5 --model haiku --out /tmp/dev.jsonl
python3 -I packages/bench/live/bench.py --set heldout --reps 5 --model haiku --out /tmp/heldout.jsonl
python3 -I packages/bench/live/dollars.py /tmp/dev.jsonl /tmp/heldout.jsonl
```

---

## Further Reading

- [DESIGN.md](DESIGN.md) — system architecture and core invariants
- [PLAN.md](PLAN.md) — implementation log and scope tradeoffs
- [docs/adr/](docs/adr/) — architectural decision records (`0001`–`0033`)
- [SECURITY.md](SECURITY.md) — threat model, redaction, Guard, and OS sandboxing
