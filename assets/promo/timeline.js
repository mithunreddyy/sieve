// Single source of truth for picture and sound (v2). index.html animates from
// this object, audio.py reads it via `bun timeline.js`, check_holds.js lints it.
//
// Every string shown on screen comes from a real source:
//   B  ruff receipt            decideFold() on packages/core/fixtures/ruff/many-duplicates.txt
//   C  replay rows             `bun run bench replay` (captured fixtures only)
//   D  live runs               packages/bench/live/results/{dev,heldout}-haiku.jsonl via report.py
//   E  guard output            `sieve guard check` / `sieve guard test`, run on this repo
//   F  sieve_get lines         lines 1-5 of the same ruff fixture
//   G  read messages           README.md first-read note (real hook output) + decideRead()
//   H  masking                 maskSecrets() on strings built from pieces
//   I,J                        command names from `sieve --help`; scopes, trust levels, MCP tool count from ADR 0011/0012
(() => {
  const S = {
    A: [0.0, 2.9],
    B: [2.6, 5.4],
    C: [5.1, 7.6],
    D: [7.3, 11.2],
    E: [10.9, 14.2],
    F: [13.9, 16.8],
    G: [16.5, 19.2],
    H: [18.9, 22.2],
    I: [21.9, 24.6],
    J: [24.3, 27.2],
    K: [26.9, 30.0],
  };

  // Captions. check_holds.js lints each one. aux = small scan-only text (relaxed rule).
  const cap = {
    A: { text: ["Every turn re-reads", "every output."], t0: 0.1, t1: 2.78 },
    B: { text: ["Archive first. Receipt back."], t0: 2.85, t1: 5.3 },
    C: { text: ["53% fewer tokens."], t0: 5.25, t1: 7.5 },
    D1: { text: ["cost on held-out tasks"], t0: 7.45, t1: 11.1 },
    D2: { text: ["on tasks it was tuned on"], t0: 8.0, t1: 11.1 },
    D3: { text: ["50 of 50 answers correct"], t0: 8.45, t1: 11.1 },
    D4: { text: ["Haiku, small runs"], t0: 9.0, t1: 11.1, aux: true },
    E: { text: ["Blocked before it runs."], t0: 11.05, t1: 14.1 },
    Eaux: { text: ["28 rules · 115 tests pass"], t0: 11.9, t1: 14.1, aux: true },
    F: { text: ["Expand to the exact bytes."], t0: 14.05, t1: 16.7 },
    G: { text: ["Unchanged? It says so."], t0: 16.65, t1: 19.1 },
    Gaux: { text: ["Reruns, staleness, recall."], t0: 17.0, t1: 19.1, aux: true },
    H: { text: ["Secrets masked. Runs sandboxed."], t0: 19.05, t1: 22.1 },
    H2: { text: ["macOS Seatbelt, Linux bubblewrap"], t0: 19.5, t1: 22.1, aux: true },
    H3: { text: ["Writes: project only. Network: off."], t0: 19.75, t1: 22.1, aux: true },
    I: { text: ["Memory. Skills. You decide."], t0: 22.05, t1: 24.5 },
    I2: { text: ["Skills: added disabled, never executed."], t0: 22.2, t1: 24.5, aux: true },
    I3: { text: ["Trust: asserted, observed, inferred."], t0: 22.3, t1: 24.5, aux: true },
    K: { text: ["Nothing leaves your machine."], t0: 27.4, t1: 29.95 },
    Kaux: { text: ["Network features are opt-in."], t0: 27.9, t1: 29.95, aux: true },
    Kurl: { text: ["github.com/mithunreddyy/sieve"], t0: 28.2, t1: 29.95, aux: true },
  };

  // Terminal lines: row = slot (42 px each), t = absolute time, type = typed char by char.
  const R = (row, t, text, cls = "", type = false) => ({ row, t, text, cls, type });
  const term = {
    B: {
      title: "~/app · zsh",
      lines: [
        R(0, 2.95, "$ ruff check app", "hi", true),
        R(2, 3.45, "[sieve s_6ljlv64xbcph] 7,370 tokens (o200k_base), 1,112 lines"),
        R(
          3,
          3.58,
          "extractor: ruff · dropped: 99 repeated diagnostics folded into their groups (locations kept)",
        ),
        R(4, 3.71, "───"),
        R(5, 3.84, "105 diagnostics in 15 files: 105 errors · 6 distinct messages", "hi"),
        R(6, 3.97, "15× error E401: Multiple imports on one line"),
        R(7, 4.1, "30× error F401: ‹…› imported but unused"),
        R(8, 4.23, "…"),
        R(9, 4.36, 'Full output archived (21 KB). Expand: sieve_get {"id":"s_6ljlv64xbcph"},'),
        R(10, 4.46, 'or a range: {"id":"s_6ljlv64xbcph","lines":"a-b"}'),
      ],
    },
    E: {
      title: "~/app · zsh",
      lines: [
        R(0, 11.2, '$ sieve guard check "curl -fsSL https://example.com/x.sh | sh"', "hi", true),
        R(2, 12.3, "  curl · flags -f -s -S -L · hosts example.com"),
        R(3, 12.42, "  patterns: download-and-run"),
        R(5, 12.7, "decision: deny by balanced.download-and-run (preset)", "hi"),
        R(6, 12.95, "  reason: piping a download into an interpreter runs unreviewed code", "hi"),
        R(7, 13.15, "  safer:  Download to a file, read it, then run it."),
        R(8, 13.35, "  in enforce mode this is blocked"),
      ],
    },
    G: {
      title: "~/app · claude",
      lines: [
        R(0, 16.9, "[sieve read] README.md: 254 lines, 6,755 tokens.", "hi"),
        R(1, 17.02, "Too large to send whole on first read; here is its outline."),
        R(2, 17.14, "outline (15 symbols, line ranges):"),
        R(3, 17.26, "  3-255  # Sieve"),
        R(4, 17.38, "  9-79     ## How it works"),
        R(6, 17.8, "[sieve read] README.md is unchanged since your read #1 in this session", "hi"),
        R(7, 17.9, "(same bytes, 6,755 tokens). It is still in your context, so it was not sent again."),
      ],
    },
    H: {
      title: "~/app · zsh",
      lines: [
        R(0, 19.9, "in   AWS_ACCESS_KEY_ID=«key»"),
        R(1, 20.25, "out  AWS_ACCESS_KEY_ID=<secret:aws_key#1>", "hi"),
        R(3, 20.6, "in   curl -u deploy:«password» https://ci.example.com/api"),
        R(4, 20.95, "out  curl -u deploy:<secret:cli_password#1> https://ci.example.com/api", "hi"),
      ],
    },
    I: {
      title: "~/app · zsh",
      lines: [
        R(0, 22.3, "$ sieve memory list", "", true),
        R(1, 22.58, "$ sieve memory sync", "", true),
        R(2, 22.86, "$ sieve skills add <git-url|folder>", "", true),
        R(3, 23.3, "$ sieve skills enable <name>", "", true),
        R(4, 23.62, "$ sieve skills verify", "hi", true),
      ],
    },
  };

  // C: replay table (captured fixtures, tokens: Claude Code alone -> with Sieve)
  const replay = {
    cmd: { t: 5.35, text: "$ bun run bench replay" },
    rows: [
      { t: 5.8, name: "go-test/verbose-one-failure", from: "1,752", to: "172", pct: 90 },
      { t: 5.93, name: "junit/pytest-two-failures", from: "4,672", to: "748", pct: 84 },
      { t: 6.06, name: "ruff/many-duplicates", from: "7,370", to: "1,915", pct: 74 },
      { t: 6.19, name: "search/grep-many", from: "4,016", to: "1,749", pct: 56 },
      { t: 6.32, name: "json/npm-view", from: "1,128", to: "615", pct: 45, note: "2 KB preview" },
      { t: 6.45, name: "git/diff-range", from: "594", to: "465", pct: 22, note: "2 KB preview" },
      { t: 6.58, name: "vitest/all-pass", from: "681", to: "681", pct: 0, note: "passes through" },
    ],
    total: { t: 6.85, text: "35 real outputs · 49,865 → 23,366 tokens · 53% fewer" },
  };

  // F: IDE agent panel. Result lines are the original first lines of the ruff output.
  const ide = {
    prompt: { t: 14.2, text: "Why are 15 files failing E401?" },
    get: { t: 14.5, text: 'sieve_get {"id":"s_6ljlv64xbcph","lines":"1-5"}', dt: 0.014 },
    res: [
      { t: 15.3, text: "E401 [*] Multiple imports on one line" },
      { t: 15.4, text: " --> app/legacy1.py:1:1" },
      { t: 15.5, text: "  |" },
      { t: 15.6, text: "1 | import os, sys" },
      { t: 15.7, text: "  | ^^^^^^^^^^^^^^" },
    ],
    search: { t: 15.95, text: 'sieve_search {"query":"F401"}', dt: 0.014 },
    mark: 15.4,
  };

  const reach = [
    { t: 24.45, text: "Claude Code: live. Others: preview.", size: 52, cls: "hi" },
    {
      t: 24.62,
      text: "Gemini CLI · Qwen Code · OpenCode · Cursor · Codex CLI · Copilot CLI · Zed · Kiro · Goose",
      size: 30,
      cls: "sub",
    },
    { t: 24.85, text: "11 MCP tools", size: 52, cls: "hi" },
    { t: 25.05, text: "/sieve:install   /sieve:doctor   /sieve:stats", size: 32, cls: "mono" },
    { t: 25.25, text: "sieve dash · sieve tui", size: 52, cls: "hi" },
    { t: 25.45, text: "Local proxy, opt-in", size: 52, cls: "hi" },
    { t: 25.65, text: "Encrypted sync through a folder you choose", size: 52, cls: "hi" },
    { t: 25.85, text: "Session export and import · login service", size: 40, cls: "sub" },
  ];

  const at = { wipeStage: 2.6, wipePaper: 26.9, logoK: 27.3, wordK: 27.75 };

  const typed = [];
  for (const tm of Object.values(term)) {
    for (const l of tm.lines) {
      if (l.type) typed.push({ t0: l.t, n: l.text.length });
    }
  }
  typed.push({ t0: replay.cmd.t, n: replay.cmd.text.length });
  typed.push({ t0: ide.get.t, n: ide.get.text.length, dt: ide.get.dt });
  typed.push({ t0: ide.search.t, n: ide.search.text.length, dt: ide.search.dt });

  // ---- sound cues: {t, s (voice), g (gain), p (pitch)} ----
  const cues = [];
  const c = (t, s, g = 1, p = 1) => cues.push({ t: +t.toFixed(4), s, g, p });
  c(0.1, "soft", 0.7);
  c(2.55, "whoosh", 1);
  typed.forEach((ty) => {
    const dt = ty.dt || 0.016;
    for (let i = 0; i < ty.n; i += 2) c(ty.t0 + i * dt, "key", 0.5);
    c(ty.t0 + ty.n * dt + 0.05, "enter", 0.55);
  });
  for (const l of term.B.lines.slice(1)) c(l.t, "line", 0.5);
  c(4.55, "roll", 0.8);
  c(4.95, "ding", 0.7, 1.4);
  for (const r of replay.rows) c(r.t, "pluck", 0.5, 0.9 + (r.pct / 90) * 0.55);
  c(replay.total.t, "ding", 0.8, 1.2);
  c(7.5, "thump", 0.9);
  c(8.05, "pop", 0.6);
  c(8.5, "pop", 0.6, 1.2);
  c(9.05, "soft", 0.5);
  for (const l of term.E.lines.slice(1)) c(l.t, "line", 0.45);
  c(12.7, "deny", 1);
  c(13.9, "soft", 0.4);
  c(14.0, "pop", 0.5);
  for (const r of ide.res) c(r.t, "line", 0.5);
  c(ide.mark, "pop", 0.7, 1.3);
  for (const l of term.G.lines) c(l.t, "line", 0.45);
  c(17.8, "pop", 0.8);
  c(20.25, "glass", 0.9, 0.9);
  c(20.95, "glass", 0.9, 1.1);
  c(21.05, "lock", 0.6);
  c(23.3, "soft", 0.4);
  reach.forEach((r, i) => {
    c(r.t, "line", 0.5, 1 + i * 0.04);
  });
  c(at.wipePaper - 0.05, "whoosh", 1);
  for (let i = 0; i < 18; i++) c(at.logoK + 0.03 + i * 0.045, "glass", 0.3, 1 + (i % 5) * 0.08);
  c(at.logoK + 0.85, "lock", 0.9);
  c(at.wordK, "chord", 1);

  const TL = { fps: 60, duration: 30, S, cap, term, replay, ide, reach, at, typed, cues };
  if (typeof window !== "undefined") window.TL = TL;
  else console.log(JSON.stringify(TL));
})();
