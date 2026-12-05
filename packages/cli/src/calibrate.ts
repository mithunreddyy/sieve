import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type CalibrationReport,
  calibrateExtractorPolicies,
  type FoldObservation,
  GlobalStore,
  loadConfig,
  mergeCalibratedScales,
  ProjectStore,
  paths,
  renderCalibration,
  resolveProject,
  upsertExtractBudgetScalesToml,
} from "@sieve/core";

export interface CalibrateOptions {
  cwd?: string;
  all?: boolean;
  alpha?: number;
  extraTurn?: number;
}

/** Collect real fold observations from the current project (or all registered projects) and calibrate. */
export function collectCalibration(opts: CalibrateOptions = {}): CalibrationReport {
  const cfg = loadConfig();
  const obs: FoldObservation[] = [];
  if (opts.all) {
    if (existsSync(paths.globalDb())) {
      const gs = new GlobalStore(paths.globalDb());
      try {
        const projs = gs.db.query("SELECT key, root, name FROM projects").all() as Array<{
          key: string;
          root: string;
          name: string;
        }>;
        for (const p of projs) {
          if (!existsSync(paths.projectDb(p.key))) continue;
          const ps = new ProjectStore({ ...p, worktree: p.root });
          try {
            obs.push(...ps.foldObservations());
          } finally {
            ps.close();
          }
        }
      } finally {
        gs.close();
      }
    }
  } else {
    const ref = resolveProject(opts.cwd ?? process.cwd());
    if (existsSync(paths.projectDb(ref.key))) {
      const ps = new ProjectStore(ref);
      try {
        obs.push(...ps.foldObservations());
      } finally {
        ps.close();
      }
    }
  }
  return calibrateExtractorPolicies(obs, {
    targetAlpha: opts.alpha ?? cfg.extract.target_alpha,
    extraTurnTokens: opts.extraTurn ?? cfg.extract.extra_turn_tokens,
  });
}

/** Apply calibrated budget scales into `configFile` (default `~/.sieve/config.toml`). */
export function applyCalibrationScales(
  report: CalibrationReport,
  configFile = join(paths.home(), "config.toml"),
): { applied: boolean; configFile: string; budgetScales: Record<string, number> } {
  const cfg = loadConfig(configFile);
  const merged = mergeCalibratedScales(report, cfg.extract.budget_scales);
  const changed =
    Object.keys(merged).length > 0 && JSON.stringify(merged) !== JSON.stringify(cfg.extract.budget_scales);
  if (!changed) return { applied: false, configFile, budgetScales: merged };
  const existingToml = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
  const updated = upsertExtractBudgetScalesToml(existingToml, merged);
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, updated);
  return { applied: true, configFile, budgetScales: merged };
}

/** `sieve calibrate [--all] [--alpha 0.15] [--extra-turn 2200] [--apply] [--json]`: evaluate and optionally apply fold risk policies. */
export function calibrateCommand(args: string[]): number {
  const flagVal = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i === -1) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const hasFlag = (name: string): boolean => {
    const i = args.indexOf(name);
    if (i === -1) return false;
    args.splice(i, 1);
    return true;
  };

  const json = hasFlag("--json");
  const all = hasFlag("--all");
  const apply = hasFlag("--apply");
  const rawAlpha = flagVal("--alpha");
  const rawExtra = flagVal("--extra-turn");
  const alpha = rawAlpha !== undefined ? Number(rawAlpha) : undefined;
  const extraTurn = rawExtra !== undefined ? Number(rawExtra) : undefined;
  if (alpha !== undefined && (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1)) {
    console.error("sieve: --alpha must be between 0 and 1");
    return 2;
  }
  if (extraTurn !== undefined && (!Number.isFinite(extraTurn) || extraTurn < 0)) {
    console.error("sieve: --extra-turn must be >= 0");
    return 2;
  }
  const report = collectCalibration({ all, alpha, extraTurn });
  const applied = apply ? applyCalibrationScales(report) : undefined;
  if (json) {
    console.log(JSON.stringify(applied ? { ...report, ...applied } : report, null, 2));
  } else {
    console.log(renderCalibration(report));
    if (applied) {
      if (applied.applied) {
        const list = Object.entries(applied.budgetScales)
          .map(([k, v]) => `${k}=${v}x`)
          .join(", ");
        console.log(`\nApplied budget scales to ${applied.configFile}: ${list}`);
        console.log(
          "Restart a running daemon (`sieve daemon stop`) so future hooks pick up the updated config.",
        );
      } else {
        console.log("\nNo new extractor relaxations recommended; config.toml unchanged.");
      }
    }
  }
  return 0;
}
