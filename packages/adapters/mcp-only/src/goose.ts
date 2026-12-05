import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AgentSetup, canonical, type FileChange } from "@sieve/adapter-kit";
import type { McpOnlyOptions } from "./index.ts";

/**
 * Goose reads its MCP servers from `extensions:` in `config.yaml`, which users edit by hand and which holds
 * comments. Rewriting it would drop them, so Sieve edits it as TEXT: one marked block, inserted as the first
 * child of `extensions:` (or appended with its own `extensions:` key), and removed by its markers.
 *
 * The edit is only written when it provably changes nothing else: the file is parsed before and after, and
 * the result must equal the old document plus `extensions.sieve`. Anything the text edit cannot do that
 * safely (an inline `extensions: {}`, an unmarked `sieve` entry, a file that does not parse) is refused with
 * the block to merge by hand.
 */

const NAME = "sieve";
const START = ">>> sieve (managed by `sieve setup`; `sieve setup --remove` deletes this block) >>>";
const END = "<<< sieve <<<";

export const gooseConfigPath = (o: McpOnlyOptions): string =>
  o.settingsFile ??
  (o.home
    ? join(o.home, ".config", "goose", "config.yaml")
    : process.env.GOOSE_PATH_ROOT
      ? join(process.env.GOOSE_PATH_ROOT, "config", "config.yaml")
      : join(homedir(), ".config", "goose", "config.yaml"));

const q = (s: string) => JSON.stringify(s);

/** The extension entry, indented by `ind` under the extension's name. */
function entryLines(o: McpOnlyOptions, ind: string): string[] {
  const step = "  ";
  const k = ind + step;
  return [
    `${ind}${NAME}:`,
    `${k}enabled: true`,
    `${k}type: stdio`,
    `${k}name: ${NAME}`,
    `${k}description: ${q("Sieve: archives large tool output and makes it searchable")}`,
    `${k}cmd: ${q(o.sievePath)}`,
    `${k}args:`,
    ...[...(o.sieveArgs ?? []), "mcp"].map((a) => `${k}${step}- ${q(a)}`),
    `${k}envs: {}`,
    `${k}timeout: 300`,
  ];
}

type Doc = Record<string, unknown>;
function parse(text: string, file: string): Doc {
  try {
    const v = Bun.YAML.parse(text) as unknown;
    if (v === null || v === undefined) return {};
    if (typeof v !== "object" || Array.isArray(v)) throw new Error("the top level is not a mapping");
    return v as Doc;
  } catch (e) {
    throw new Error(`${file} does not parse as YAML (${(e as Error).message}); Sieve will not edit it.`);
  }
}

const extensionsOf = (d: Doc): Record<string, unknown> =>
  d.extensions && typeof d.extensions === "object" ? (d.extensions as Record<string, unknown>) : {};

export function planGoose(o: McpOnlyOptions, remove = false): FileChange[] {
  const file = gooseConfigPath(o);
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  const eol = before?.includes("\r\n") ? "\r\n" : "\n";
  const text = (before ?? "").replaceAll("\r\n", "\n");
  const doc = parse(text, file);
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();

  const startAt = lines.findIndex((l) => l.trim() === `# ${START}`);
  const endAt = lines.findIndex((l, i) => i > startAt && l.trim() === `# ${END}`);
  const managed = startAt >= 0 && endAt > startAt;
  const have = extensionsOf(doc)[NAME];

  const handBlock = (why: string) => {
    const block = ["extensions:", ...entryLines(o, "  ")].join("\n");
    return new Error(`${why} Merge this under "extensions:" in ${file} by hand:\n${block}`);
  };

  let next: string[];
  if (remove) {
    if (managed) next = [...lines.slice(0, startAt), ...lines.slice(endAt + 1)];
    else if (have === undefined) return [];
    else
      throw new Error(`"${NAME}" in ${file} was not added by Sieve; remove it from "extensions:" by hand.`);
  } else if (managed) {
    const ind = lines[startAt]!.match(/^\s*/)![0];
    const topLevel = ind === "";
    const body = topLevel ? ["extensions:", ...entryLines(o, "  ")] : entryLines(o, ind);
    next = [...lines.slice(0, startAt + 1), ...body, ...lines.slice(endAt)];
  } else if (have !== undefined) {
    throw handBlock(`"${NAME}" already exists in ${file} and Sieve did not add it, so it is left alone.`);
  } else {
    const extAt = lines.findIndex((l) => /^extensions:\s*(#.*)?$/.test(l));
    if (extAt >= 0) {
      const child = lines.slice(extAt + 1).find((l) => l.trim() !== "" && !l.trim().startsWith("#"));
      const ind = child && /^\s+/.test(child) ? child.match(/^\s*/)![0] : "  ";
      next = [
        ...lines.slice(0, extAt + 1),
        `${ind}# ${START}`,
        ...entryLines(o, ind),
        `${ind}# ${END}`,
        ...lines.slice(extAt + 1),
      ];
    } else if (lines.some((l) => /^extensions:/.test(l))) {
      throw handBlock(`"extensions:" in ${file} is written inline, which a text edit cannot extend safely.`);
    } else {
      next = [...lines, `# ${START}`, "extensions:", ...entryLines(o, "  "), `# ${END}`];
    }
  }

  const after = `${next.join("\n")}\n`.replaceAll("\n", eol);
  if (before !== null && after === before) return [];
  if (before === null && remove) return [];

  // The guarantee: the new document is the old one plus (or minus) the sieve entry, nothing else.
  const want: Doc = JSON.parse(JSON.stringify(doc));
  const ext = { ...extensionsOf(want) };
  if (remove) delete ext[NAME];
  else ext[NAME] = (Bun.YAML.parse(entryLines(o, "").join("\n")) as Doc)[NAME];
  if (Object.keys(ext).length > 0) want.extensions = ext;
  else delete want.extensions;
  const got = parse(after.replaceAll("\r\n", "\n"), file);
  if (canonical(got) !== canonical(want))
    throw handBlock(
      `A text edit of ${file} would change more than the Sieve entry, so Sieve will not write it.`,
    );

  return [
    {
      file,
      before,
      after,
      summary: remove ? [`remove MCP extension "${NAME}"`] : [`MCP extension "${NAME}" → ${o.sievePath} mcp`],
    },
  ];
}

export function verifyGoose(o: McpOnlyOptions): string[] {
  const file = gooseConfigPath(o);
  let doc: Doc;
  try {
    doc = parse(existsSync(file) ? readFileSync(file, "utf8") : "", file);
  } catch (e) {
    return [`cannot read ${file}: ${(e as Error).message}`];
  }
  const e = extensionsOf(doc)[NAME] as { cmd?: string; enabled?: unknown; type?: string } | undefined;
  if (!e) return [`MCP extension "${NAME}" is not registered in ${file}`];
  const problems: string[] = [];
  if (e.enabled === false) problems.push(`MCP extension "${NAME}" is disabled in ${file}`);
  if (e.cmd && !existsSync(e.cmd)) problems.push(`MCP command not found: ${e.cmd}`);
  return problems;
}

export function gooseSpec(snippet: string): AgentSetup<McpOnlyOptions> {
  return {
    agent: "goose",
    support: "preview",
    mcpOnly: true,
    detect: (home = homedir()) => existsSync(join(home, ".config", "goose")) || !!Bun.which("goose"),
    after: `Sieve is connected to Goose through MCP only: no hooks, so nothing is shortened automatically. Add this to ~/.config/goose/.goosehints or your project's .goosehints yourself (Sieve does not edit them):\n\n${snippet}`,
    plan: planGoose,
    verify: verifyGoose,
  };
}
