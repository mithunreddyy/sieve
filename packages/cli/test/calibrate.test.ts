import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalStore, loadConfig, ProjectStore, renderCalibration, resolveProject } from "@sieve/core";
import { applyCalibrationScales, collectCalibration } from "../src/calibrate.ts";

let home: string;
let origHome: string | undefined;
let repoA: string;
let repoB: string;

beforeAll(() => {
  origHome = process.env.SIEVE_HOME;
  home = mkdtempSync(join(tmpdir(), "sv-cal-"));
  process.env.SIEVE_HOME = home;
  repoA = join(home, "repo-a");
  repoB = join(home, "repo-b");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });

  const refA = resolveProject(repoA);
  const refB = resolveProject(repoB);
  const gs = new GlobalStore();
  gs.touchProject(refA);
  gs.touchProject(refB);
  gs.close();

  const psA = new ProjectStore(refA);
  const itemA = psA.put("output\n".repeat(400), {
    sessionId: "s1",
    worktree: refA.worktree,
    sourceKind: "tool",
    source: "bash",
  });
  for (let i = 0; i < 10; i++) {
    psA.recordFold({
      at: 100 + i,
      sessionId: "s1",
      agent: "claude-code",
      tool: "Bash",
      kind: "fold",
      extractor: "json",
      archiveId: itemA.id,
      tokensIn: 10_000,
      tokensOut: 600,
    });
  }
  psA.close();

  const psB = new ProjectStore(refB);
  const itemB = psB.put("log line\n".repeat(400), {
    sessionId: "s2",
    worktree: refB.worktree,
    sourceKind: "tool",
    source: "bash",
  });
  for (let i = 0; i < 10; i++) {
    psB.recordFold({
      at: 200 + i,
      sessionId: "s2",
      agent: "claude-code",
      tool: "Bash",
      kind: "fold",
      extractor: "tight-prose",
      archiveId: itemB.id,
      tokensIn: 3_000,
      tokensOut: 1_100,
    });
  }
  psB.db.run(
    "UPDATE folds SET expanded = 1 WHERE extractor = 'tight-prose' AND id <= (SELECT MIN(id) + 5 FROM folds WHERE extractor = 'tight-prose')",
  );
  psB.close();
});

afterAll(() => {
  if (origHome === undefined) delete process.env.SIEVE_HOME;
  else process.env.SIEVE_HOME = origHome;
  rmSync(home, { recursive: true, force: true });
});

describe("sieve calibrate CLI collector", () => {
  test("collects single-project and cross-project SQLite fold telemetry and renders table", () => {
    const single = collectCalibration({ cwd: repoA });
    expect(single.totalFolds).toBe(10);
    expect(single.totalExpanded).toBe(0);
    expect(single.policies[0]!.action).toBe("keep");
    expect(single.netTrajectorySavings).toBe(94_000);

    const allExplicit = collectCalibration({ all: true, alpha: 0.15, extraTurn: 2_200 });
    expect(allExplicit.totalFolds).toBe(20);
    expect(allExplicit.totalExpanded).toBe(6);
    const prose = allExplicit.policies.find((p) => p.extractor === "tight-prose")!;
    expect(prose.expanded).toBe(6);
    expect(prose.recommendedBudgetScale).toBeGreaterThanOrEqual(1.5);
    const table = renderCalibration(allExplicit);
    expect(table).toContain("## Conformal compression calibration");
    expect(table).toContain("tight-prose");
    expect(table).toContain("json");

    const cfgPath = join(home, "config.toml");
    writeFileSync(cfgPath, "# keep header\n[stats]\ninput_price_per_mtok = 5\n");
    const res1 = applyCalibrationScales(allExplicit, cfgPath);
    expect(res1.applied).toBe(true);
    expect(res1.budgetScales["tight-prose"]).toBeGreaterThanOrEqual(1.5);
    expect(readFileSync(cfgPath, "utf8")).toContain("# keep header");
    expect(loadConfig(cfgPath).stats.input_price_per_mtok).toBe(5);
    expect(loadConfig(cfgPath).extract.budget_scales["tight-prose"]).toBeGreaterThanOrEqual(1.5);

    const res2 = applyCalibrationScales(allExplicit, cfgPath);
    expect(res2.applied).toBe(false);
  });
});
