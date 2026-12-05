// 60 s cut. Single source of truth for picture, sound and music sync.
// 120 BPM: one beat = 0.5 s, one bar = 2 s. Every scene starts on a beat.
//
// Every string shown comes from a real source (same rules as the 30 s cut):
//   S2  pipeline labels        README "How it works" diagram
//   S3  ruff receipt           decideFold() on packages/core/fixtures/ruff/many-duplicates.txt
//   S5  replay rows            `bun run bench replay` (captured fixtures only)
//   S6  live runs              packages/bench/live/results/{dev,heldout}-haiku.jsonl via report.py
//   S7  hook notes             verbatim messages this repo's hook produced in a real session
//   S8  read messages          README.md first-read note + decideRead()
//   S10 masking                maskSecrets() on strings built from pieces
//   S11 guard                  `sieve guard check` / `sieve guard test`
//   S12 scopes, trust, skills  docs/adr/0011-memory-and-skills.md
//   S13 tool names, agents     tool list, PLAN.md, README
//   S14 commands               `sieve --help`
(() => {
  const S = {
    S1: [0, 4],
    S2: [4, 9],
    S3: [9, 14],
    S4: [14, 17],
    S5: [17, 21],
    S6: [21, 25],
    S7: [25, 29],
    S8: [29, 33],
    S9: [33, 36],
    S10: [36, 40],
    S11: [40, 44],
    S12: [44, 48],
    S13: [48, 52],
    S14: [52, 55.5],
    S15: [55.5, 60],
  };
  const t = (s, off) => +(S[s][0] + off).toFixed(3);
  const end = (s, off = 0.1) => +(S[s][1] - off).toFixed(3);

  // Captions (lint: check_holds.js). aux = small scan text, relaxed rule.
  const cap = {
    S1: { text: ["Every turn re-reads", "every output."], t0: t("S1", 0.1), t1: end("S1", 0.2) },
    S2: { text: ["Between tool and model."], t0: t("S2", 0.15), t1: end("S2") },
    S2a: { text: ["about 2 ms"], t0: t("S2", 1.6), t1: end("S2"), aux: true },
    S2b: { text: ["Daemon down? Passes through."], t0: t("S2", 2.0), t1: end("S2"), aux: true },
    S3: { text: ["Archive first. Receipt back."], t0: t("S3", 0.15), t1: end("S3") },
    S4a: { text: ["Failures kept whole."], t0: t("S4", 0.1), t1: end("S4") },
    S4b: { text: ["Errors are never cut."], t0: t("S4", 0.45), t1: end("S4") },
    S5: { text: ["53% fewer tokens."], t0: t("S5", 0.15), t1: end("S5") },
    S6a: { text: ["cost on held-out tasks"], t0: t("S6", 0.1), t1: end("S6") },
    S6b: { text: ["on tasks it was tuned on"], t0: t("S6", 0.65), t1: end("S6") },
    S6c: { text: ["50 of 50 answers correct"], t0: t("S6", 1.1), t1: end("S6") },
    S6d: { text: ["Haiku, small runs"], t0: t("S6", 1.6), t1: end("S6"), aux: true },
    S7: { text: ["Short notes, exact lines."], t0: t("S7", 0.15), t1: end("S7") },
    S8: { text: ["Unchanged? It says so."], t0: t("S8", 0.15), t1: end("S8") },
    S8a: { text: ["Reruns: fixed, new, still failing."], t0: t("S8", 0.6), t1: end("S8"), aux: true },
    S9: { text: ["Expand to the exact bytes."], t0: t("S9", 0.15), t1: end("S9") },
    S10: { text: ["Secrets masked. Runs sandboxed."], t0: t("S10", 0.15), t1: end("S10") },
    S10a: { text: ["macOS Seatbelt, Linux bubblewrap"], t0: t("S10", 1.2), t1: end("S10"), aux: true },
    S10b: { text: ["Writes: project only"], t0: t("S10", 1.4), t1: end("S10"), aux: true },
    S10c: { text: ["Network: off"], t0: t("S10", 1.6), t1: end("S10"), aux: true },
    S10d: { text: ["Credentials: unreadable"], t0: t("S10", 1.8), t1: end("S10"), aux: true },
    S11: { text: ["Blocked before it runs."], t0: t("S11", 0.15), t1: end("S11") },
    S11a: { text: ["Audit log, hash-chained."], t0: t("S11", 1.0), t1: end("S11"), aux: true },
    S11b: { text: ["28 rules · 115 tests pass"], t0: t("S11", 1.6), t1: end("S11"), aux: true },
    S12a: { text: ["Facts with trust levels."], t0: t("S12", 0.15), t1: end("S12") },
    S12b: { text: ["Skills you enable."], t0: t("S12", 0.8), t1: end("S12") },
    S12c: { text: ["Added disabled"], t0: t("S12", 1.0), t1: end("S12"), aux: true },
    S12d: { text: ["Never executed"], t0: t("S12", 1.4), t1: end("S12"), aux: true },
    S12e: { text: ["Checksum or no load"], t0: t("S12", 1.8), t1: end("S12"), aux: true },
    S13: { text: ["Claude Code: live. Others: preview."], t0: t("S13", 0.15), t1: end("S13") },
    S13a: {
      text: ["Gemini CLI · Qwen Code · OpenCode · Cursor · Codex CLI · Copilot CLI · Zed · Kiro · Goose"],
      t0: t("S13", 0.3),
      t1: end("S13"),
      aux: true,
    },
    S13b: {
      text: ["/sieve:install   /sieve:doctor   /sieve:stats"],
      t0: t("S13", 1.5),
      t1: end("S13"),
      aux: true,
    },
    S14a: { text: ["Local dashboard."], t0: t("S14", 0.15), t1: end("S14") },
    S14b: { text: ["Opt-in gateway."], t0: t("S14", 0.45), t1: end("S14") },
    S14c: { text: ["Encrypted folder sync."], t0: t("S14", 0.75), t1: end("S14") },
    S14d: {
      text: ["stats · export · import · service · upgrade · purge"],
      t0: t("S14", 0.9),
      t1: end("S14"),
      aux: true,
    },
    S15a: { text: ["Never blocks the agent. Nothing is lost."], t0: t("S15", 1.2), t1: 59.95, aux: true },
    S15b: { text: ["Network features are opt-in."], t0: t("S15", 1.6), t1: 59.95, aux: true },
    S15c: { text: ["github.com/mithunreddyy/sieve"], t0: t("S15", 2.0), t1: 59.95, aux: true },
  };

  const R = (row, ts, text, cls = "", type = false, dt = 0.016) => ({ row, t: ts, text, cls, type, dt });
  const term = {
    S3: {
      title: "~/app · zsh",
      lines: [
        R(0, t("S3", 0.4), "$ ruff check app", "hi", true),
        R(2, t("S3", 1.0), "[sieve s_6ljlv64xbcph] 7,370 tokens (o200k_base), 1,112 lines"),
        R(
          3,
          t("S3", 1.13),
          "extractor: ruff · dropped: 99 repeated diagnostics folded into their groups (locations kept)",
        ),
        R(4, t("S3", 1.26), "───"),
        R(5, t("S3", 1.39), "105 diagnostics in 15 files: 105 errors · 6 distinct messages", "hi"),
        R(6, t("S3", 1.52), "15× error E401: Multiple imports on one line"),
        R(7, t("S3", 1.65), "30× error F401: ‹…› imported but unused"),
        R(8, t("S3", 1.78), "…"),
        R(9, t("S3", 1.91), 'Full output archived (21 KB). Expand: sieve_get {"id":"s_6ljlv64xbcph"},'),
        R(10, t("S3", 2.01), 'or a range: {"id":"s_6ljlv64xbcph","lines":"a-b"}'),
      ],
    },
    S8: {
      title: "~/app · claude",
      lines: [
        R(0, t("S8", 0.4), "[sieve read] README.md: 254 lines, 6,755 tokens.", "hi"),
        R(1, t("S8", 0.52), "Too large to send whole on first read; here is its outline."),
        R(2, t("S8", 0.64), "outline (15 symbols, line ranges):"),
        R(3, t("S8", 0.76), "  3-255  # Sieve"),
        R(4, t("S8", 0.88), "  9-79     ## How it works"),
        R(6, t("S8", 1.5), "[sieve read] README.md is unchanged since your read #1 in this session", "hi"),
        R(
          7,
          t("S8", 1.6),
          "(same bytes, 6,755 tokens). It is still in your context, so it was not sent again.",
        ),
      ],
    },
    S10: {
      title: "~/app · zsh",
      lines: [
        R(0, t("S10", 0.4), "in   AWS_ACCESS_KEY_ID=«key»"),
        R(1, t("S10", 0.75), "out  AWS_ACCESS_KEY_ID=<secret:aws_key#1>", "hi"),
        R(3, t("S10", 1.1), "in   curl -u deploy:«password» https://ci.example.com/api"),
        R(4, t("S10", 1.45), "out  curl -u deploy:<secret:cli_password#1> https://ci.example.com/api", "hi"),
      ],
    },
    S11: {
      title: "~/app · zsh",
      lines: [
        R(
          0,
          t("S11", 0.15),
          '$ sieve guard check "curl -fsSL https://example.com/x.sh | sh"',
          "hi",
          true,
          0.012,
        ),
        R(1, t("S11", 1.0), "decision: deny by balanced.download-and-run (preset)", "hi"),
        R(2, t("S11", 1.15), "  reason: piping a download into an interpreter runs unreviewed code"),
        R(4, t("S11", 1.35), '$ sieve guard check "git push --force origin main"', "hi", true, 0.012),
        R(5, t("S11", 2.05), "decision: deny by balanced.force-push-protected (preset)", "hi"),
        R(6, t("S11", 2.2), "  safer:  git push --force-with-lease origin HEAD:refs/heads/<your-branch>"),
      ],
    },
  };

  const replay = {
    cmd: { t: t("S5", 0.15), text: "$ bun run bench replay" },
    rows: [
      { t: t("S5", 0.6), name: "go-test/verbose-one-failure", from: "1,752", to: "172", pct: 90 },
      { t: t("S5", 0.7), name: "junit/pytest-two-failures", from: "4,672", to: "748", pct: 84 },
      { t: t("S5", 0.8), name: "ruff/many-duplicates", from: "7,370", to: "1,915", pct: 74 },
      { t: t("S5", 0.9), name: "search/grep-many", from: "4,016", to: "1,749", pct: 56 },
      { t: t("S5", 1.0), name: "json/npm-view", from: "1,128", to: "615", pct: 45, note: "2 KB preview" },
      { t: t("S5", 1.1), name: "git/diff-range", from: "594", to: "465", pct: 22, note: "2 KB preview" },
      { t: t("S5", 1.2), name: "vitest/all-pass", from: "681", to: "681", pct: 0, note: "passes through" },
    ],
    total: { t: t("S5", 1.5), text: "35 real outputs · 49,865 → 23,366 tokens · 53% fewer" },
  };

  const ide = {
    prompt: { t: t("S9", 0.2), text: "Why are 15 files failing E401?" },
    get: { t: t("S9", 0.4), text: 'sieve_get {"id":"s_6ljlv64xbcph","lines":"1-5"}', dt: 0.012 },
    res: [0, 1, 2, 3, 4].map((i) => ({
      t: t("S9", 1.05 + i * 0.08),
      text: [
        "E401 [*] Multiple imports on one line",
        " --> app/legacy1.py:1:1",
        "  |",
        "1 | import os, sys",
        "  | ^^^^^^^^^^^^^^",
      ][i],
    })),
    search: { t: t("S9", 1.6), text: 'sieve_search {"query":"F401"}', dt: 0.012 },
    mark: t("S9", 1.2),
  };

  // S7: verbatim hook notes (real session output, shown as three stacked cards)
  const notes = [
    {
      t: t("S7", 0.4),
      label: "matching lines",
      lines: [
        "[sieve] Exact lines of this output (archived as s_pj4sklz4jwfx)",
        "that match your request, with their line numbers;",
        "no need to run it again.",
      ],
    },
    {
      t: t("S7", 1.1),
      label: "staleness",
      lines: [
        "[sieve] Since you read them, these files changed on disk",
        "(not by your edits): assets/promo/index.html (changed).",
      ],
    },
    {
      t: t("S7", 1.8),
      label: "recall",
      lines: [
        "[sieve] Earlier output matching this request (pointers only;",
        "expand one if it helps):",
        "- Bash: cd ~/.claude/plugins && find cache marketplaces … · 9d ago",
      ],
    },
  ];

  // S2 pipeline: nodes and packet timing
  const pipe = {
    nodes: [
      { name: "Claude Code", sub: "runs the tool", t: t("S2", 0.45) },
      { name: "sieve-hook", sub: "Go, 2.3 MB", t: t("S2", 0.65) },
      { name: "sieved", sub: "daemon", t: t("S2", 0.85) },
      { name: "SQLite archive", sub: "chunks + FTS5 search", t: t("S2", 1.05) },
    ],
    out: { t0: t("S2", 1.5), hops: [0.5, 0.45, 0.45] }, // seconds per hop: tool->hook->daemon->archive
    back: { t0: t("S2", 2.95), dur: 1.3 },
    socket: { t: t("S2", 1.9), text: "unix socket" },
  };

  const memory = {
    scopes: [
      { name: "everywhere", t: t("S12", 0.35) },
      { name: "repo", t: t("S12", 0.6) },
      { name: "project", t: t("S12", 0.85) },
      { name: "worktree", t: t("S12", 1.1) },
    ],
    trust: [
      { name: "asserted", t: t("S12", 1.5) },
      { name: "observed", t: t("S12", 1.65) },
      { name: "inferred", t: t("S12", 1.8) },
    ],
  };
  const skills = [
    { cmd: "$ sieve skills add <git-url|folder>", note: "Added disabled", id: "S12c", t: t("S12", 1.0) },
    { cmd: "$ sieve skills enable <name>", note: "Never executed", id: "S12d", t: t("S12", 1.4) },
    { cmd: "$ sieve skills verify", note: "Checksum or no load", id: "S12e", t: t("S12", 1.8) },
  ];

  const tools = [
    "sieve_batch",
    "sieve_get",
    "sieve_index",
    "sieve_read",
    "sieve_recall",
    "sieve_remember",
    "sieve_resume",
    "sieve_run",
    "sieve_schema",
    "sieve_search",
    "sieve_stats",
  ].map((n, i) => ({ name: n, t: t("S13", 0.55 + i * 0.07) }));

  const at = { wipeStage: 4.0, wipePaper: 55.5, logoK: 55.9, wordK: 56.3, hit: 55.5 };

  const typed = [];
  for (const tm of Object.values(term)) {
    for (const l of tm.lines) {
      if (l.type) typed.push({ t0: l.t, n: l.text.length, dt: l.dt });
    }
  }
  typed.push({ t0: replay.cmd.t, n: replay.cmd.text.length, dt: 0.016 });
  typed.push({ t0: ide.get.t, n: ide.get.text.length, dt: ide.get.dt });
  typed.push({ t0: ide.search.t, n: ide.search.text.length, dt: ide.search.dt });

  // ---- sound effect cues (music is composed in audio.py from the same section times) ----
  const cues = [];
  const c = (ts, s, g = 1, p = 1) => cues.push({ t: +ts.toFixed(4), s, g, p });
  c(0.05, "soft", 0.6);
  typed.forEach((ty) => {
    for (let i = 0; i < ty.n; i += 2) c(ty.t0 + i * ty.dt, "key", 0.45);
    c(ty.t0 + ty.n * ty.dt + 0.05, "enter", 0.5);
  });
  // scene boundaries: soft low hit on the beat
  Object.entries(S).forEach(([k, [s]]) => {
    if (s > 0 && k !== "S15") c(s, "tick", 0.7);
  });
  c(at.wipeStage - 0.05, "whoosh", 1);
  // S1 bars
  for (let i = 0; i < 5; i++) c(0.9 + i * 0.4, "pop", 0.45, 0.9 + i * 0.1);
  // S2 pipeline
  pipe.nodes.forEach((n, i) => {
    c(n.t, "pluck", 0.5, 1 + 0.12 * i);
  });
  let tt = pipe.out.t0;
  for (const h of pipe.out.hops) {
    tt += h;
    c(tt, "pop", 0.55, 0.9 + 0.1 * pipe.out.hops.indexOf(h));
  }
  c(pipe.back.t0, "whoosh", 0.4);
  c(pipe.back.t0 + pipe.back.dur, "ding", 0.7, 1.3);
  // S3
  for (const l of term.S3.lines.slice(1)) c(l.t, "line", 0.45);
  c(t("S3", 2.5), "roll", 0.8);
  c(t("S3", 2.95), "ding", 0.8, 1.4);
  // S4
  c(t("S4", 0.15), "thump", 0.8);
  c(t("S4", 0.5), "thump", 0.9, 1.15);
  // S5
  for (const r of replay.rows) c(r.t, "pluck", 0.45, 0.9 + (r.pct / 90) * 0.55);
  c(replay.total.t, "ding", 0.8, 1.2);
  // S6
  c(t("S6", 0.15), "thump", 1);
  c(t("S6", 0.7), "pop", 0.6);
  c(t("S6", 1.15), "pop", 0.6, 1.2);
  c(t("S6", 1.65), "soft", 0.5);
  // S7
  notes.forEach((n, i) => {
    c(n.t, "pop", 0.6, 1 + i * 0.12);
  });
  // S8
  for (const l of term.S8.lines) c(l.t, "line", 0.4);
  c(t("S8", 1.5), "pop", 0.8);
  // S9
  for (const r of ide.res) c(r.t, "line", 0.45);
  c(ide.mark, "pop", 0.7, 1.3);
  // S10
  c(t("S10", 0.75), "glass", 0.9, 0.9);
  c(t("S10", 1.45), "glass", 0.9, 1.1);
  c(t("S10", 1.55), "lock", 0.6);
  [1.4, 1.6, 1.8].forEach((o, i) => {
    c(t("S10", o), "pop", 0.45, 1 + i * 0.1);
  });
  // S11
  for (const l of term.S11.lines.filter((l) => !l.type)) c(l.t, "line", 0.4);
  c(t("S11", 1.0), "deny", 1);
  c(t("S11", 2.05), "deny", 1);
  for (let i = 0; i < 5; i++) c(t("S11", 1.0 + i * 0.18), "pop", 0.4, 0.9 + i * 0.1);
  // S12
  memory.scopes.forEach((m, i) => {
    c(m.t, "pop", 0.5, 0.8 + i * 0.15);
  });
  memory.trust.forEach((m, i) => {
    c(m.t, "glass", 0.4, 1 + i * 0.1);
  });
  skills.forEach((s, i) => {
    c(s.t, "pop", 0.5, 1 + i * 0.12);
  });
  // S13
  tools.forEach((tl, i) => {
    c(tl.t, "line", 0.4, 1 + (i % 4) * 0.06);
  });
  // S14
  [0.15, 0.45, 0.75].forEach((o, i) => {
    c(t("S14", o), "pop", 0.55, 1 + i * 0.12);
  });
  // S15
  c(at.wipePaper - 0.05, "whoosh", 1);
  for (let i = 0; i < 18; i++) c(at.logoK + 0.03 + i * 0.045, "glass", 0.3, 1 + (i % 5) * 0.08);
  c(at.logoK + 0.85, "lock", 0.9);
  c(at.wordK, "chord", 1);

  const TL = {
    fps: 60,
    duration: 60,
    bpm: 120,
    S,
    cap,
    term,
    replay,
    ide,
    notes,
    pipe,
    memory,
    skills,
    tools,
    at,
    typed,
    cues,
  };
  if (typeof window !== "undefined") window.TL = TL;
  else console.log(JSON.stringify(TL));
})();
