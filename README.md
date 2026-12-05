# Sieve

**Sieve keeps your AI coding agent from drowning in its own tool output.**

When an AI agent such as Claude Code runs your tests, reads a log, or opens a big file, all of that text goes into the model's memory. Most of it is noise: thousands of passing tests, repeated log lines, boilerplate. The noise costs money, and it pushes out the things the agent actually needs to remember.

Sieve sits in the middle. It saves the full output on your computer and gives the agent a short summary instead: the errors, the important lines, and a claim ticket. If the agent needs the full text later, it hands in the ticket and gets every byte back.

> Status: **pre-release**. There is no download yet; you build it from source. It is used every day with Claude Code on macOS. License: Apache-2.0.

---

## Contents

1. [The idea in one picture](#the-idea-in-one-picture)
2. [A real example](#a-real-example)
3. [Words you will see](#words-you-will-see)
4. [Should you install it?](#should-you-install-it)
5. [Results](#results)
6. [Install](#install)
7. [How it works, step by step](#how-it-works-step-by-step)
8. [The 11 tools the agent gets](#the-11-tools-the-agent-gets)
9. [What has not been checked yet](#what-has-not-been-checked-yet)
10. [Run the tests and benchmarks yourself](#run-the-tests-and-benchmarks-yourself)

---

## The idea in one picture

Think of a coat check. You hand over a heavy coat, you get a small ticket, and you can get the coat back whenever you want. Sieve does the same with tool output.

```text
   Without Sieve                          With Sieve

   tool runs                              tool runs
      │                                      │
      ▼                                      ▼
   3,000 lines of output          Sieve saves all 3,000 lines on your disk
      │                                      │
      ▼                                      ▼
   all of it goes into           the agent gets a short summary:
   the agent's memory              the failure, a count of what passed,
                                   and a ticket (an id like s_q6krz4opguxq)
                                             │
                                             ▼
                                  need more? sieve_get with the ticket
                                  returns the original, exactly
```

Three promises Sieve keeps, each checked by tests:

| Promise | What it means for you |
|---|---|
| **Nothing is lost** | The full output is saved before anything is shortened. The ticket always gets it back exactly. (Secrets such as API keys are the one exception: they are masked before saving, so they never sit in the database.) |
| **Errors are never cut** | Error lines always reach the agent in full. |
| **It never gets in the way** | If Sieve crashes, is slow, or is not running, the agent gets the normal output as if Sieve were not there. |

---

## A real example

During testing, a command printed 3,000 lines: 2,999 passing tests and one failure. That is 38,010 tokens (about 128 KB). Here is everything the agent received from Sieve instead:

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

The one line that matters (the failure on line 1501) is there word for word. The 2,999 passing lines became one summary line. The ticket `s_q6krz4opguxq` brings back all 3,000 lines if needed.

---

## Words you will see

| Word | Plain meaning |
|---|---|
| **Agent** | An AI that writes code by running tools on your machine, for example Claude Code. |
| **Tool output** | The text a command prints: test results, logs, file contents, search results. |
| **Token** | The unit AI models read and charge for. Roughly 3 to 4 characters of English. Fewer tokens means a cheaper, less cluttered conversation. |
| **Context** | The model's working memory for this conversation. It has a size limit. |
| **Compaction** (`/compact`) | When the context fills up, the agent summarises the conversation and forgets the details. Sieve keeps a short note of what mattered so the agent can pick up again. |
| **Receipt** | Sieve's short summary of a large output, with a ticket id. |
| **Archive** | The local database on your disk where Sieve keeps the full outputs (`~/.sieve`). |
| **Hook** | A small program Claude Code calls after each tool runs. This is how Sieve sees the output. |
| **MCP** | A standard way to give an agent extra tools. Sieve adds 11 of them (listed below). |
| **Daemon** | A background program. Sieve's is called `sieved`; it stops on its own after 30 idle minutes. |

---

## Should you install it?

**It is a good fit if:**

- your sessions run long test suites, read large logs, or return big JSON;
- your sessions run long enough to hit compaction;
- you want every tool output saved and searchable later.

**It is probably not worth it if:**

- your sessions are short and your main goal is a lower bill. On short tasks, the live tests below show a small saving at best;
- you are on Windows (not supported);
- you use an agent other than Claude Code and need more than search (see the next table).

**What it costs you to run:**

- a background program that starts on demand and stops after 30 idle minutes;
- a `sieve` program of 111 to 136 MB (most of that is the Bun runtime built into it);
- disk space for the archive, which grows until you delete old entries (`sieve purge`).

**Which agents work:**

| Agent | How well |
|---|---|
| Claude Code | Fully. Large outputs are replaced by receipts. Used every day. |
| Gemini CLI, Qwen Code, OpenCode, Cursor, Codex CLI, Copilot CLI | Preview. Built from each agent's docs and tested with recorded examples, but never tried in a real session. Most of these agents do not let Sieve replace output, so Sieve only saves it and makes it searchable. |
| Zed, Goose, other MCP apps | The 11 tools only, no automatic summaries. |

**Which computers:** macOS is where it is built and used. Linux passes the automated test run (CI) but is not used day to day. Windows does not work.

---

## Results

Everything here was measured on 5 December 2026 with Claude Code 2.1.335 on a Mac. The code was commit `d5c64b3` plus uncommitted changes (fingerprint `7f554222704b`, stored next to the raw results). Nothing below is an estimate unless it says so.

### 1. Does it save money in real sessions?

**Short answer: a little on some tasks, nothing you can count on for others.**

**How it was tested.** We gave Claude Code (the Haiku model) small, realistic coding tasks: find a bug in a log, fix a failing test, read a config. We ran each task 5 times without Sieve and 5 times with Sieve, in fresh project folders, with all other plugins turned off. We recorded the dollar cost Claude Code reported for each run and checked whether the answer was correct. "Dev" tasks were used while building Sieve. "Held-out" tasks were written separately and never used for tuning, so they are the fairer test.

| Task set | Runs compared | Cost without Sieve | Cost with Sieve | Saved | Likely range of the true saving | Correct answers (without / with) |
|---|---:|---:|---:|---:|---|---|
| Dev (6 tasks) | 30 pairs | $0.0698 | $0.0640 | **8.3%** | 3.9% to 13.1% | 30/30 · 30/30 |
| Held-out (10 tasks) | 50 pairs | $0.1488 | $0.1457 | **2.1%** | −4.9% to 9.2% | 50/50 · 50/50 |

How to read the "likely range": we resampled the runs 10,000 times to see how much the result could move by chance (a 95% bootstrap interval). For the held-out set the range includes zero, so **we cannot say Sieve saved money there**.

Task by task, the held-out results go both ways:

| Held-out task | Saved with Sieve |
|---|---:|
| `build` | **+47.7%** |
| `migration_rollback` | +4.6% |
| `deps` | +3.8% |
| `fixrerun` | −2.0% |
| `multi_log_chain` | −3.1% |
| `api_outlier` | −7.3% |
| `pytest_traceback` | −7.6% |
| `correlate` | −8.4% |
| `lint_cascade` | −14.4% |
| `refactor_symbol` | −18.9% |

A negative number means Sieve cost more. In those tasks the agent took extra steps with Sieve (227 steps in total against 207 without). Sieve never made an answer wrong.

**Why older numbers were bigger.** On Claude Code 2.1.319, the same kind of test showed 33.2% (dev) and 7.3% (held-out) savings. Newer Claude Code versions already shorten large output themselves, so there is less left for Sieve to save on short tasks. An earlier run on 2.1.335 showed 1.7% and 1.1%. All raw results are in [`packages/bench/live/results/`](packages/bench/live/results/).

Total cost of this test: **$0.43 for 160 sessions.**

### 2. How much does it shrink tool output?

These tests replay saved output through Sieve without calling any AI, so they cost nothing and give the same answer every time. "Facts lost" checks a list of must-keep details (an error message, a version number, a failing file) for each output.

| What was tested | Before → after | Smaller by | Facts lost |
|---|---|---:|---|
| 35 real outputs (tests, logs, git, JSON, web pages), compared with what Claude Code shows on its own | 49,865 → 23,125 tokens | **54%** | 0 that Claude Code would have shown |
| Outputs over 30 KB (Claude Code itself only shows a 2 KB preview of these) | 13,396 → 3,807 tokens | **72%** | 1 of 5 with Sieve, 3 of 5 without |
| 5 typical cases (logs, stack traces, JSON, tests, code) | 102,180 → 18,435 tokens | **82%** | none |
| First read of large source files (Sieve sends an outline plus the relevant functions) | 146,793 → 15,563 tokens | **89%** | 12 of 12 targets found |

One catch on the last row: if the agent then needs the whole file, it pays for the outline and the full file.

### 3. Long sessions (a simulation, not live)

Short tasks rarely fill the context. Long ones do, and that is where Sieve should help most. Sieve ran six scripted 30-step sessions, each with one or two compactions. The "with Sieve" side used the real Sieve. The "without Sieve" side is **a simulation** of how Claude Code 2.1.335 behaves, not a real session.

| | Without Sieve (simulated) | With Sieve |
|---|---:|---:|
| Total tokens across the 6 sessions | 3,660,962 | 969,933 (**73.5% fewer**) |
| Details still remembered after compaction | 53% | **100%** |

Treat this as an upper bound. A real-session version of this test exists (`packages/bench/live/long_session.py`) but has not been run yet.

### 4. Does it find things again?

When the agent searches the archive, how often is the right result first?

| Test | Right result first | In the top 5 | Score (MRR, 1.0 is perfect) |
|---|---:|---:|---:|
| Archive search, 24 practice questions | 79% | 96% | 0.865 |
| Archive search, 16 held-out questions | 88% | | 0.906 |

### 5. Is it fast and stable?

| Check | Result |
|---|---|
| Time Sieve adds to a small tool call | typically 2.24 ms; 99% of calls under 4.76 ms |
| Time for a 600 KB output | 99% of calls under 12.99 ms |
| Claude Code's time limit for a hook | 250 ms (Sieve's own release limit: 30 ms warm, 200 ms for large output; both pass) |
| Automated tests (`bun test`) | **1,191 pass, 0 fail** |
| Go hook tests, type checks, lint | all pass |
| The 11 agent tools, tested end to end | 22 tests pass |

---

## Install

You need [Bun](https://bun.sh) 1.4 or newer and [Go](https://go.dev) 1.23 or newer.

```sh
# 1. Get the code and build it
git clone https://github.com/mithunreddyy/sieve.git
cd sieve
bun install
bun run build                                      # creates dist/sieve and dist/sieve-hook

# 2. See what setup would change, without changing anything
./dist/sieve setup --agents claude-code --dry-run

# 3. Set it up for Claude Code (your settings are backed up first)
./dist/sieve setup --agents claude-code

# 4. Check that everything is working
./dist/sieve doctor
```

**To remove it:** `./dist/sieve setup --remove`. To put your settings back exactly as they were: `./dist/sieve setup --restore <backup-folder>`.

<details>
<summary><strong>Or install it as a Claude Code plugin</strong></summary>

```sh
claude plugin marketplace add mithunreddyy/sieve
claude plugin install sieve@sieve
```

Inside Claude Code:

1. Run `/sieve:install --from <path-to-your-dist-folder>` (there is no download yet, so point it at your build).
2. Run `/mcp` and reconnect `sieve`, or restart Claude Code.
3. Run `/sieve:doctor` to check.

If you used `sieve setup` before, run `sieve setup --remove --agents claude-code` first so Sieve is not installed twice.

</details>

**Everyday commands:**

| Command | What it does |
|---|---|
| `sieve status` | Is Sieve running, which agents use it, what isolation is in force |
| `sieve stats` | How much it saved, after subtracting what Sieve itself added |
| `sieve doctor` | Checks the install and tells you how to fix problems |
| `sieve purge --older-than 30 --yes` | Deletes archived output older than 30 days |

---

## How it works, step by step

```text
 Claude Code ──hook──▶ sieve-hook (small Go program) ──▶ sieved (background) ──▶ archive on your disk
      ▲                                                       │
      └──────────────── short summary + ticket ◀──────────────┘

 Claude Code ──MCP──▶ sieve mcp ──▶ sieved                   (the 11 tools)
```

1. **A tool finishes.** Claude Code passes its output to `sieve-hook`, which forwards it to the background program over a private local connection.
2. **Secrets are hidden.** Anything that looks like a password, token or key becomes `<secret:kind#N>`.
3. **The output is saved first.** Its ticket id is a fingerprint (hash) of the text, so the same output always gets the same id.
4. **Small output is left alone.** Anything under 4 KB, or anything Sieve cannot shrink much, goes to the agent unchanged.
5. **A specialist summarises the rest.** Different kinds of output get different handling:

   | Output | What the agent gets |
   |---|---|
   | Test runs and linters | Every failure in full; passing tests counted, not listed |
   | JSON | The shape of the data, unusual values, and a few samples |
   | Logs | Repeated lines grouped into patterns; rare lines and errors kept |
   | Large source files | An outline plus the functions related to your request; on a re-read, "unchanged" or only what changed |
   | Running the same command again | What got fixed, what is new, what still fails |

6. **The summary is the same every time.** It depends only on the output, never on the time or session. That keeps the AI provider's cache working, which keeps costs down. A test checks this.

**Extra safety features**, each with its own tests:

- **Guard** checks shell commands before they run and blocks risky ones (on by default).
- **Sandbox**: commands run through `sieve_run` are isolated from the rest of your system on macOS and Linux, and Sieve tells you honestly when isolation is not available.
- **Memory** saves project facts between sessions and refuses to store passwords.
- **Local proxy** (optional) shortens old tool results in the conversation history.

Sieve never contacts the internet unless you turn on a feature that needs it.

---

## The 11 tools the agent gets

| Tool | In plain words |
|---|---|
| `sieve_get` | "Give me the full output for this ticket" (or just lines 40 to 80). |
| `sieve_search` | "Find where I saw this error before." |
| `sieve_read` | Read a file smartly: an outline for big files, only the changes on a re-read. |
| `sieve_run` | Run a command safely in the sandbox and get a summary back. |
| `sieve_batch` | Run several commands at once and get back only the lines that answer a question. |
| `sieve_index` | Add folders, notes, or web pages (if allowed) to the search. |
| `sieve_resume` | "Remind me what I was doing" after a compaction. |
| `sieve_remember` | Save a fact about the project for later sessions. |
| `sieve_recall` | Look up saved facts; warns when a fact may be out of date. |
| `sieve_schema` | Show a tool's full instructions when the proxy shortened them. |
| `sieve_stats` | How much has been saved, how fast hooks run, how many compactions happened. |

---

## What has not been checked yet

We only claim what tests or real runs have shown. These have not been shown yet:

- No agent other than Claude Code has been tried in a real session.
- Windows does not work.
- Linux has only been tested by the automated CI runs.
- Savings on long, compaction-heavy sessions have not been measured with real sessions (only the simulation above).
- There is no signed, downloadable release, so `/sieve:install` has nothing to download yet.
- The optional proxy has only been tested against a fake AI server.

---

## Run the tests and benchmarks yourself

```sh
bun run build && ./dist/sieve daemon stop    # build, and make sure the new build is used

bun test                                     # all automated tests
bun run bench all                            # output shrinking, file reads, speed
bun run bench sessions                       # long-session simulation
bun run bench search                         # search quality
```

The live cost test calls the Claude API and **costs real money** (about $0.43 for both task sets with Haiku):

```sh
python3 -I packages/bench/live/bench.py --set dev --reps 5 --model haiku --out /tmp/dev.jsonl
python3 -I packages/bench/live/bench.py --set heldout --reps 5 --model haiku --out /tmp/heldout.jsonl
python3 -I packages/bench/live/dollars.py /tmp/dev.jsonl /tmp/heldout.jsonl
```

To re-check the numbers in this README from the saved results, at no cost:

```sh
python3 -I packages/bench/live/dollars.py packages/bench/live/results/*-cc2.1.335-r2.jsonl
```

---

## Learn more

- [DESIGN.md](DESIGN.md): how every part is built
- [PLAN.md](PLAN.md): what is done, what is missing, and what changed along the way
- [docs/adr/](docs/adr/): why key decisions were made
- [SECURITY.md](SECURITY.md): how secrets and the sandbox are handled
