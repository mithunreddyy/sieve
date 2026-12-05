// Legibility lint: every caption must stay settled on screen long enough to read.
//   need (normal) = 0.9 s + 0.2 s per word      need (aux, scan-only) = 0.9 s + 0.1 s per word
//   entrance      = 0.45 s + 0.01 s per character (the same formula index.html animates with)
// Run: bun check_holds.js   (exit 1 on any failure)
const { execFileSync } = require("node:child_process");
const TL = JSON.parse(execFileSync("bun", [`${__dirname}/timeline.js`], { encoding: "utf8" }));
let bad = 0;
for (const [id, c] of Object.entries(TL.cap)) {
  const text = c.text.join(" ");
  const words = text.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
  const chars = Math.max(...c.text.map((l) => l.length));
  const entrance = 0.45 + 0.01 * chars;
  const hold = c.t1 - (c.t0 + entrance);
  const need = c.aux ? 0.9 + 0.1 * words : 0.9 + 0.2 * words;
  const ok = hold >= need;
  if (!ok) bad++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${id.padEnd(5)} ${String(words).padStart(2)}w hold ${hold.toFixed(2)}s need ${need.toFixed(2)}s  ${text.slice(0, 60)}`,
  );
}
// scene order and total length
const ends = Object.values(TL.S).map((s) => s[1]);
console.log(`scenes end at ${Math.max(...ends)}s (duration ${TL.duration}s)`);
if (Math.max(...ends) !== TL.duration) bad++;
process.exit(bad ? 1 : 0);
