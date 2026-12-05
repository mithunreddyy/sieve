<p align="center">
  <img src="assets/logo/concept-hex/sieve-hex.svg" width="130" alt="Sieve logo: a sphere of hexagon cells">
</p>

<h1 align="center">Sieve</h1>

<p align="center">
  <strong>A local-first context engine for AI coding agents.</strong><br>
  Save bulky tool output privately on your disk, hand the model a tiny lossless bookmark instead, and let it search or expand exact lines on demand.
</p>

<p align="center">
  <code>Apache-2.0</code> · <code>Pre-1.0</code> · <code>Zero Cloud Calls by Default</code> · <code>Claude Code Live + Preview Adapters</code>
</p>

---

## Why Sieve Exists (The 30-Second Explanation)

When your AI coding assistant runs tests, linters, builds, API curls, or log searches, those commands can dump **hundreds or thousands of lines** into the chat window:

1. Without help, the AI pays tokens to read walls of `PASS test 1…319` noise just to spot the one `FAIL` on line 172.
2. Even worse, **everything in the conversation window gets re-sent on later turns** (until the host agent clears or compacts history).
3. If the host *does* compact history (to prevent running out of context), important earlier discoveries, edited file paths, and error IDs often disappear, forcing the AI to re-run commands all over again.

**Sieve acts like a smart librarian between your tools and the AI model:**
- It **archives the exact original output first** (masking any accidental API keys/secrets before touching SQLite).
- It replaces noisy multi-kilobyte output with a **short, deterministic receipt** containing failures, rare lines, key stats, and an archive ID (`s_…`).
- It gives the AI **11 MCP tools** (`sieve_get`, `sieve_search`, `sieve_read`, `sieve_resume`, etc.) so it can jump straight to any archived line or survive context `/compact` resets without losing earlier findings.

> **Honest Status (`Pre-1.0`):** Slices 1–11 are built and verified in automated suites (`1,188` Bun tests + Go unit tests); Slice 12 is built as far as local testing allows ([PLAN.md](PLAN.md)). Live end-to-end model sessions have been run on **Claude Code only** (all other agent integrations are `preview`). `sieve_run` sandboxing is tested on macOS (Seatbelt) and Linux (bubblewrap CI runner); Windows has no sandbox or daemon transport yet ([docs/threat-model.md](docs/threat-model.md)).

---

## Concrete Example: Before vs. After Sieve

Suppose a custom test script prints **320 lines (`22 KB` / `6,082` tokens)** where 319 tests pass and 1 fails in the middle.

**Without Sieve:** The AI absorbs all 320 lines (`6,082` tokens).

**With Sieve (`169` tokens — `97%` fewer, nothing lost):**

```text
[sieve s_3dblwo7re6jh] 6,082 tokens (o200k_base), 320 lines
extractor: repeats · dropped: 319 lines folded into 1 repeating template
───
320 lines in 2 templates:
319× PASS src/module<n>/case<n>.test.ts > handles input variant <n> (<n> ms)   (L1–L320)
L172: FAIL src/auth/token.test.ts > rejects an expired token: expected status 401, received 200
───
Full output archived (22 KB). Expand: sieve_get {"id":"s_3dblwo7re6jh"}, or a range: {"id":"s_3dblwo7re6jh","lines":"a-b"}
Do not re-run the command to see more.
```

---

## How It Works Under the Hood

Sieve is split into three lightweight local pieces that never touch the network by default:

```text
 Claude Code ──hook──▶ sieve-hook (Go, 2.3 MB) ──unix socket──▶ sieved (daemon) ──▶ SQLite archive
     ▲                  ~2.5 ms warm; passes output               │  gzip blobs + FTS5 + trigram search
     │                  untouched if daemon is down               │  AST outlines + session log + Guard
     └──── pure receipt + separate request-hint note ◀────────────┘
 Claude Code ──MCP───▶ sieve mcp (stdio) ──▶ sieved   (11 tools: sieve_get, sieve_search, sieve_read, …)
```

1. **Tool finishes -> Go shim intercepts (`PostToolUse`):** `sieve-hook` sends the tool output to the local daemon over a private Unix domain socket. If the daemon is stopped, busy, or errors, the shim exits `0` cleanly and passes the original output through untouched (**never blocks your session**).
2. **Archive before folding:** The daemon masks secret patterns (tokens, keys, `.env` credentials -> `<secret:kind#N>`), computes a content-addressed hash ID (`s_…`), and stores the compressed bytes in per-project SQLite (`indexStep` + FTS5/trigram indexing runs in tiny background slices so hooks never stall).
3. **Skip tiny outputs:** Outputs under **4 KB** (or any fold saving `< 768` characters or `< 10%`) pass through untouched.
4. **Pick the right specialist:** Format-aware extractors compress the output cleanly while lifting every error line verbatim.
5. **Attach a separate request hint (prompt-pure):** So prompt caches never break, the receipt itself depends **only** on the tool output bytes. Separately, Sieve can attach up to `800 B` of `additionalContext` containing exact lines matching rare terms from your latest prompt.

### What Happens to Different Kinds of Output?

| Output Type | What Sieve Keeps vs. Drops |
|---|---|
| **Test Runners & Linters** (`vitest`, `pytest`, `go test`, `junit`, `playwright`, `eslint`, `biome`, `ruff`, `mypy`, `clang`, `rustc`) | Keeps **every failure and error whole**; groups duplicated diagnostics while preserving every file/line location; drops passing boilerplate and redundant stack frames. |
| **Structured Data** (`JSON` arrays, CSV `tables`, `git log/diff`, `grep/rg`, `HTML`, `logs`) | Keeps schema summaries, error/status anomalies, statistical/categorical outliers, diversity samples (`crush`), grouped matches by file/line, and Drain log templates. |
| **Unrecognized Repetitive Text** | Groups lines seen `3+` times by template (`case<n>`) in original reading order while printing **rare lines and errors verbatim**. |
| **Source Files Over `16 KB` (`Read` / `sieve_read`)** | First read returns a Tree-sitter AST outline + functions matching your prompt + 1-hop cross-file symbol definitions. Repeating a read says **unchanged** (`~89%` fewer tokens) or sends **changed hunks only**. |
| **Command Reruns & Cross-Call Overlap** | Rerunning a passing command returns one line; rerunning a suite reports `fixed / new / still failing`. Repeated blocks across different commands fold cleanly in-epoch (`blockdedup`). |
| **Errors & Guarded Commands** | Tool errors are **never truncated** (only ANSI terminal escape codes stripped). `PreToolUse` runs the local **Guard** rule engine before risky commands. |

<details>
<summary><strong>Deep Dive: Claude Code Specifics & Sieve's 6 Core Guarantees</strong></summary>

**Measured Claude Code Internals (`2.1.319` / `2.1.335`):**
- Outputs over **`~30,000` bytes** are truncated by Claude Code *before* hooks run (it stores the file in `<session>/tool-results/` and shows the model a `2 KB` preview with or without Sieve). Sieve validates and reads the persisted file (up to `256 KiB`), archives the full bytes for `sieve_search`/`sieve_get`, and fits its receipt inside that `2 KB` preview window so tail errors are recovered instead of lost.
- `WebFetch` payloads (`{bytes, code, codeText, durationMs, result, url}`) get folded directly inside `result`.
- MCP tool schemas are deferred/loaded lazily by Claude Code (`tools/list` total across all 11 tools is `1,640` tokens; max description is `292` chars).

**Six Rules Sieve Enforces in Code:**
1. **Fail open:** Any hook failure -> exit `0` + empty stdout -> agent receives original tool output.
2. **Nothing lost:** Original bytes are archived in SQLite before any shortened receipt leaves `sieved`.
3. **Cache-safe purity:** Receipts are deterministic functions of input bytes (+ static `[extract.budget_scales]`), never embedding timestamps, session IDs, or counters (`daemon.test.ts` asserts cross-session byte equality).
4. **Errors never cut:** Error lines and failing stack locations survive every fold path.
5. **Honest accounting:** Savings are subtracted against delivered Sieve context injections (`Net saved`), tracked per extractor (`sieve calibrate`), and never measured against bytes the model wouldn't have seen anyway.
6. **Offline by default:** No remote calls unless you opt into `[fetch]`, `sieve upgrade`, or `sieve proxy`.

</details>

---

### All 11 MCP Commands at a Glance

| Tool | Plain-English Role |
|---|---|
| `sieve_get` | Expand an exact archived result (`s_…`, whole or `lines: "a-b"`) or poll a background job (`j_…`). |
| `sieve_search` | Hybrid BM25 + trigram full-text & symbol search across everything archived/indexed (includes auto spelling fix & `timeline` cursors). |
| `sieve_read` | Smart file reader: returns AST outlines + intent ranges (`>16 KB`), `unchanged` notices, or changed hunks only (`full: true` gives all numbered lines). |
| `sieve_run` | Run shell, Python, JS/TS scripts inside the OS sandbox (Seatbelt on macOS, bubblewrap on Linux) with Guard checks and folded receipts. |
| `sieve_batch` | Run multiple noisy shell commands in one call, archive them all, and return only snippets answering your specific queries. |
| `sieve_index` | Index project folders (honouring `.gitignore`), raw text snippets, or opt-in HTTPS docs (`[fetch] enabled = true`) for later search. |
| `sieve_resume` | Retrieve the compact `<= 2 KB` session state block (`goal`, open errors, decisions, todos, changed files, archived evidence `s_…` pointers) after compaction, or expand row `seq` verbatim. |
| `sieve_remember` | Save lasting project/global facts (`subject`, `predicate`, `object`) with trust capping (`observed` vs user-corroborated `asserted`), automatic supersession, and credential refusal. |
| `sieve_recall` | Query saved facts by words or subject, flagging facts whose mentioned files changed on disk (`possibly out of date`). |
| `sieve_schema` | Retrieve the full JSON schema for a tool whose bulky description (`>1.5 KB`) was trimmed by the local HTTP proxy (`sieve proxy`). |
| `sieve_stats` | Inspect total archived items, net token savings (minus injected hints), conformal expansion tax (`sieve_get` rate & Wilson 95% UB), hook p50/p99, and proxy KV-cache metrics. |

---

## Results & Benchmarks

Sieve is evaluated across **three transparent layers** — never extrapolating unrun benchmarks as measured fact:

1. **Controlled Replay & Unit Gates** — Reproducible deterministic compression, smart reads, conformal calibration, and live stdio MCP verification in this repo.
2. **Real-Binary Latency Benchmarks** — Live end-to-end round trips (`dist/sieve-hook` -> `dist/sieve daemon run`) under concurrent background indexing load.
3. **Live Paired `claude -p` Runs** — Neutral side-by-side runs (`baseline` vs `sieve`) billed directly from Claude Code's usage JSON (`total_cost_usd`).

---

### A. Live Paired `Claude Code` Economics (`2.1.335` vs. `2.1.319`)

When we re-ran the original 100 paired Haiku sessions on **current Claude Code `2.1.335`** (`$0.27` total API spend), the baseline itself had dropped ~3× in cost compared to `2.1.319` (`$0.0021` vs `$0.0062` per short run):

| Benchmark Set (`Haiku`, 5 reps/arm) | Pairs | Baseline $ | Sieve $ | Saved $ | Saved % (95% Bootstrap CI) | Correct (Base · Sieve) |
|---|---:|---:|---:|---:|---:|---|
| **Dev — Current (`CC 2.1.335`)** *(6 short single-command tasks)* | 30 | `$0.0632` | `$0.0622` | `+$0.0011` | **+1.7%** (−2.2% to 6.0%) | 30/30 · 30/30 |
| **Held-Out — Current (`CC 2.1.335`)** *(4 multi-step tasks)* | 20 | `$0.0710` | `$0.0702` | `+$0.0008` | **+1.1%** (−25.2% to 20.5%) | 20/20 · 20/20 |
| *Dev — Historical (`CC 2.1.319`)* | *30* | *`$0.1845`* | *`$0.1232`* | *`+$0.0613`* | ***+33.2%*** *(30.2% to 35.9%)* | *30/30 · 30/30* |
| *Held-Out — Historical (`CC 2.1.319`)* | *20* | *`$0.1267`* | *`$0.1174`* | *`+$0.0093`* | ***+7.3%*** *(2.0% to 12.3%)* | *20/20 · 20/20* |

**Why the headline shifted (`-33% / -7%` -> `+1.7% / +1.1%`):**

| Dev Mean per Run | Earlier Claude Code (`2.1.319`) | Current Claude Code (`2.1.335`) |
|---|---:|---:|
| Baseline uncached input tokens | `26,556` | `6,911` |
| Baseline cost per run | `$0.0062` | `$0.0021` |
| Sieve cost per run | `$0.0041` | `$0.0021` |

* **Platform absorbed single-turn bloat:** Claude Code `2.1.335` now aggressively clears/shrinks older large tool outputs on later turns, removing the baseline bloat that short 2–4 turn tasks used to pay.
* **Per-task `2.1.335` held-out variance (`dollars.py`):**
  * `build`: `$0.00594 -> $0.00358` (**`+39.7%`** saved; `cache_create` `23,944 / 12,685`, `5/5 · 5/5`)
  * `deps`: `$0.00278 -> $0.00263` (**`+5.2%`** saved; `3.8 -> 3.6` turns, `5/5 · 5/5`)
  * `fixrerun`: `$0.00303 -> $0.00423` (**`−39.5%`**; `4.4 -> 5.2` turns, `cache_create` `8,638 / 14,093`, `5/5 · 5/5`)
  * `correlate`: `$0.00246 -> $0.00359` (**`−46.3%`**; `3.4 -> 3.8` turns, `cache_create` `6,798 / 11,908`, `5/5 · 5/5`)
* **Two concrete findings fixed from those traces:** (1) On `$0.002` short runs, a single cold `cache_creation_input_tokens` write (`~24k` system+tools prompt) adds more cost (`~$0.003`) than the entire task, creating wide intervals on only 4 tasks; (2) compound Bash outputs triggered an ordering bug in `repeats` that has now been fixed (`core/src/extract/repeats.ts`).

**Two New Benchmark Harnesses Built for Realistic Workloads (`packages/bench/live/`):**
1. **Expanded 10-Task Held-Out Suite ([tasks_heldout.json](packages/bench/live/tasks_heldout.json)):** Adds `pytest_traceback`, `api_outlier`, `lint_cascade`, `refactor_symbol`, `multi_log_chain`, and `migration_rollback` alongside the original 4 tasks.
2. **30+ Turn Long-Session + `/compact` Compaction Suite ([long_session.py](packages/bench/live/long_session.py), [tasks_long.json](packages/bench/live/tasks_long.json)):** Drives resumed multi-phase `claude -p --resume` sessions (`incident_compaction`, `monorepo_migration`) across `20+ KB` logs, `>16 KB` source modules, build/test loops, explicit mid-session `/compact` resets, and post-compaction cross-phase synthesis checks *(fixture & `--dry-run` verified cleanly; live API runs ready to execute with `claude` CLI).*

---

### B. Controlled Multi-Surface Compression & Replay Benchmarks (`o200k_base`)

Measured directly from [packages/bench/src/main.ts](packages/bench/src/main.ts) on captured tool fixtures, large dependency source files, and simulated multi-turn proxy histories:

| Suite (`bun run bench <suite>`) | Scope | Input Tokens | Output Tokens | Saved | Retention / Quality |
|---|---|---:|---:|---:|---|
| **`compress`** (5 context surfaces) | `tool-json`, `tool-table`, `logs-ndjson`, `logs-stack`, `rag-prose`, `code-file`, `proxy-history` | `102,180` | `18,435` | **82%** | `7/7` (`100%` facts kept) |
| **`replay`** (35 real captured/hand outputs) | Vitest, Pytest, JUnit, Go test, Ruff, Mypy, ESLint, Biome, Clang, Git, Search, JSON, HTML | `49,865` *(CC alone)* | `23,404` *(Sieve)* | **53%** *(vs CC)* | `1` lost Sieve vs `2` CC alone (`biome/lint-repeated` past `2 KB` window); `0` regressions |
| **`replay`** (5 slice-1 synthetic tasks) | Test, build, logs, multi-file search, web table | `13,396` *(CC alone)* | `3,843` *(Sieve)* | **71%** *(vs CC)* | `1` lost Sieve vs `3` CC alone (`research-web`); `0` regressions |
| **`reads`** (12 real `node_modules` files) | `zod`, `diff`, `@modelcontextprotocol/sdk`, `typescript` | `146,793` | `15,563` | **89%** | **`12/12`** requested symbols found on first read |
| **`calibrate`** (conformal policy engine) | 56 simulated folds (`json`, `logs`, `prose-tight`) | — | — | **489,200** net tok | `10/56` expanded (`17.9%`, 95% UB `29.8%`); relaxes risky extractors |

---

### C. Live Daemon Latency, MCP End-to-End & Automated Test Suites

| Verification Suite | Outcome | Key Measured Numbers |
|---|---|---|
| **Hook Latency (`bun run bench latency`)** | **PASS** *(Release & Bench gates)* | Warm `PreToolUse`: `p50 2.45 ms`, **`p99 3.83 ms`** · Warm `PostToolUse 60 KB -> receipt`: `p50 9.34 ms`, **`p99 12.72 ms`** · Warm `60 KB file -> 2 KB receipt`: `p50 8.19 ms`, **`p99 15.10 ms`** · Cross-call `blockdedup` under un-drained `60 KB` indexing: `p50 3.55 ms`, **`p99 13.25 ms`** (gate `<= 30 ms`) · Large `2,500-item JSON` (`250 KB`): `p99 61.99 ms` / `43.05 ms` (gate `<= 200 ms`) |
| **Live MCP Suite (`live_mcp_regression.ts`)** | **24 / 24 PASS** | All 11 MCP commands tested over stdio (`dist/sieve mcp` <-> `dist/sieve daemon run`): `sieve_run` (`97%` saved on 600-line log + Seatbelt + `j_…` background job), Guard deny on dangerous command, `sieve_batch` (`46%` saved), `sieve_read` (`65%` / `89%` / `76%` progressive savings), typo spell-fix (`paymnet -> payment`), credential blocking, `sieve_resume` (`82%` saved), `sieve_schema`, transparent reconnect after daemon stop |
| **Full Bun Suite (`bun test`)** | **PASS** | **`1,188 pass, 0 fail`**, `34` snapshots, `4,217` `expect()` calls across `83` files (`82.21s`) |
| **Go Suites & Static Checks** | **PASS** | `go test -C shim`: **`9/9` pass** (`0.555s`); `helpers/linux-sandbox`: **pass** (`0.344s`); `biome check .` (`276` files, `0` fixes); `tsc --noEmit` (`0` errors) |

<details>
<summary><strong>What These Benchmarks Do (and Do Not) Prove</strong></summary>

- **Short tasks vs. multi-turn sessions:** Current Claude Code (`2.1.335`) already trims old large outputs across turns, so short 1-command tasks do not reliably save money from folding alone. Long-session (`long_session.py`) and 10-task held-out live runs have been engineered cleanly (`--dry-run` verified), and still need live API execution on your chosen model (`Haiku` or `Sonnet`) to establish live multi-turn savings intervals.
- **Controlled tasks vs. open-ended work:** Every task has deterministic pass/fail criteria; nothing here measures subjective code style over open-ended refactors.
- **Large Bash outputs (`>30 KB`):** Claude Code already truncates these to a `2 KB` preview before hooks run, so Sieve yields close to `0%` token reduction there — its benefit is recovering full errors/context into that `2 KB` preview plus `sieve_search` / `sieve_get` recall.
- **Agents & Sandboxing:** Only Claude Code has been executed in live API sessions; Gemini CLI, Qwen Code, OpenCode, Cursor, Codex, Copilot CLI, Zed, Kiro, and Goose adapters are verified on documented payloads only (`preview`). Linux bubblewrap passed Ubuntu CI runner isolation tests (`docs/threat-model.md`); Landlock is opt-in and unrun live; Windows lacks daemon IPC/sandbox.

</details>

---

## Quick Start (Build & Try Locally)

**Requirements:** [Bun](https://bun.sh) `1.4+` and [Go](https://go.dev) `1.23+` to compile (once built, the binaries are standalone).

```sh
git clone https://github.com/mithunreddyy/sieve.git
cd sieve
bun install
bun run build                                      # produces dist/sieve and dist/sieve-hook

./dist/sieve setup --agents claude-code --dry-run  # preview exact config changes first
./dist/sieve setup --agents claude-code            # backs up settings, installs hooks & MCP, rolls back on failure
./dist/sieve doctor                                # verify binaries, daemon health, hooks & config
./dist/sieve status                                # inspect active agents, counters, and data policy
```

To cleanly uninstall Sieve's hooks/MCP config later: `./dist/sieve setup --remove` (or restore your exact pre-setup snapshot with `./dist/sieve setup --restore <backup-dir>`).

---

## Reproducing Benchmarks

```sh
# 1. Offline / local daemon verification gates
bun run build
bun run bench replay        # 35 real outputs + fact retention check
bun run bench compress      # 5-surface compression summary (o200k_base)
bun run bench reads         # smart AST read savings across node_modules
bun run bench calibrate     # conformal expansion-risk calibration simulation
bun run bench latency       # live Go shim + daemon p50/p99 release gates

# 2. Live Claude Code paired runs (uses `claude` CLI and spends API credits; add --dry-run to preview)
python3 -I packages/bench/live/bench.py --set heldout --reps 5 --parallel 4 --model haiku --out /tmp/heldout.jsonl
python3 -I packages/bench/live/dollars.py /tmp/heldout.jsonl

# 3. 30+ turn long sessions with mid-session /compact compaction
python3 -I packages/bench/live/long_session.py --reps 3 --model haiku --out /tmp/long.jsonl
python3 -I packages/bench/live/report_long.py /tmp/long.jsonl

# 4. Inspect stored Claude Code 2.1.335 & 2.1.319 results
python3 -I packages/bench/live/dollars.py packages/bench/live/results/dev-haiku-cc2.1.335.jsonl packages/bench/live/results/heldout-haiku-cc2.1.335.jsonl
python3 -I packages/bench/live/report.py packages/bench/live/results/dev-haiku.jsonl
```

---

## Additional Setup, Maintenance & Security

<details>
<summary><strong>Claude Code Plugin & Pre-Release Binary Install</strong></summary>

No tagged public GitHub release exists yet, so `/sieve:install` cannot download binaries until `v0.1.0` is published. Install the plugin and point it at a local build:

```sh
claude plugin marketplace add mithunreddyy/sieve
claude plugin install sieve@sieve
# or in one step (Claude Code 2.1.275+): /plugin install sieve --marketplace mithunreddyy/sieve
```

Inside Claude Code, run `/sieve:install --from <path-to-dist-folder>`, then reconnect MCP (`/mcp`) or restart Claude Code. Check setup anytime via `/sieve:doctor` or `/sieve:stats`. (If you ran `sieve setup --agents claude-code` earlier, remove it first with `sieve setup --remove --agents claude-code` so hooks aren't registered twice.)

</details>

<details>
<summary><strong>Adaptive Budgets (`sieve calibrate --apply`), Data Retention & Web Fetch</strong></summary>

- **Closed-loop conformal budget calibration:** Inspect per-extractor expansion risk (`sieve_get` rate & conformal Wilson 95% upper bound) via `./dist/sieve calibrate` (`--all` across repos). Pass `--apply` to persist relaxed `[extract.budget_scales]` multipliers (`1.25x`, `1.5x`, `2x`) into `~/.sieve/config.toml` while preserving KV-cache purity.
- **Purging & retention:** By default Sieve retains archives until you delete them. Run `sieve purge --session <id> | --project | --older-than <days>` (`--yes` to commit and vacuum SQLite), or enable `[archive] retention_days = N` in `~/.sieve/config.toml`.
- **Web indexing:** `sieve_index { url }` stays off by default (`[fetch] enabled = false`). When enabled, only `https://` public IPs are allowed and redirects are re-checked to block SSRF.
- **Local stats:** `sieve stats` computes estimated dollars saved (`net tokens * [stats] input_price_per_mtok`, default `$3/MTok`) as an order-of-magnitude guide.

</details>

<details>
<summary><strong>Project Documentation Map</strong></summary>

- [DESIGN.md](DESIGN.md): full system architecture, socket protocol, SQLite schema, tool schemas, extractor contract, and Guard rule grammar.
- [PLAN.md](PLAN.md): vertical slice tracker, known bugs/fixes, and honest gaps before `v1.0`.
- [docs/adr/](docs/adr/): Architecture Decision Records (ADRs 0001–0032).
- [SECURITY.md](SECURITY.md) & [docs/threat-model.md](docs/threat-model.md): secret masking guarantees, sandbox boundaries, and limitations.

</details>
