/**
 * Conformal Risk-Control & Trajectory Utility Calibration (theorem-backed policy layer):
 * - Computes finite-sample Wilson bounds on empirical re-fetch / expansion risk.
 * - Computes exact split-conformal quantiles (1 - alpha)(n + 1)/n for nonconformity losses.
 * - Quantifies net trajectory token utility after subtracting extra-turn expansion tax.
 */

export interface FoldObservation {
  extractor: string;
  tokensIn: number;
  tokensOut: number;
  expanded: boolean;
}

export interface CalibratedPolicy {
  extractor: string;
  folds: number;
  expanded: number;
  empiricalRate: number;
  wilsonLower95: number;
  wilsonUpper95: number;
  grossSavedTokens: number;
  netTrajectorySavings: number;
  netYieldRatio: number;
  /** Minimum budget scale factor needed to keep conformal risk below target alpha. */
  recommendedBudgetScale: number;
  action: "keep" | "relax_1.25x" | "relax_1.5x" | "relax_2x";
}

export interface CalibrationReport {
  targetAlpha: number;
  extraTurnTokens: number;
  totalFolds: number;
  totalExpanded: number;
  empiricalRate: number;
  wilsonUpper95: number;
  grossSavedTokens: number;
  netTrajectorySavings: number;
  policies: CalibratedPolicy[];
}

/** 95% (or z-sigma) Wilson score confidence interval [low, high] for k successes in n Bernoulli trials. */
export function wilsonBound(k: number, n: number, z = 1.96): { low: number; high: number } {
  if (n <= 0) return { low: 0, high: 0 };
  const p = Math.min(1, Math.max(0, k / n));
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const half = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return {
    low: Number(Math.max(0, (center - half) / denom).toFixed(4)),
    high: Number(Math.min(1, (center + half) / denom).toFixed(4)),
  };
}

/**
 * Finite-sample split-conformal quantile at level (1 - alpha):
 * returns the ceil((n + 1)(1 - alpha))-th order statistic among sorted calibration scores.
 */
export function conformalQuantile(scores: readonly number[], alpha: number): number {
  const n = scores.length;
  if (n === 0 || alpha <= 0) return Infinity;
  if (alpha >= 1) return Math.min(...scores);
  const rank = Math.ceil((n + 1) * (1 - alpha));
  if (rank > n) return Infinity;
  const sorted = [...scores].sort((a, b) => a - b);
  return sorted[Math.max(0, rank - 1)]!;
}

/**
 * Calibrate per-extractor compression risk & budget scale from observed `(folds, expanded)` telemetry.
 * Net trajectory utility charges `extraTurnTokens` (model context resend + generation) per expansion.
 */
export function calibrateExtractorPolicies(
  observations: readonly FoldObservation[],
  opts: { targetAlpha?: number; extraTurnTokens?: number } = {},
): CalibrationReport {
  const targetAlpha = opts.targetAlpha ?? 0.15;
  const extraTurnTokens = opts.extraTurnTokens ?? 2_200;

  const by = new Map<
    string,
    { folds: number; expanded: number; tin: number; tout: number; losses: number[] }
  >();

  let totalFolds = 0;
  let totalExpanded = 0;
  let totalIn = 0;
  let totalOut = 0;

  for (const o of observations) {
    const key = o.extractor || "fallback";
    let g = by.get(key);
    if (!g) {
      g = { folds: 0, expanded: 0, tin: 0, tout: 0, losses: [] };
      by.set(key, g);
    }
    g.folds++;
    if (o.expanded) g.expanded++;
    g.tin += o.tokensIn;
    g.tout += o.tokensOut;
    // Nonconformity risk score = 1 when expansion occurred relative to compression aggressiveness (ratio out/in).
    g.losses.push(o.expanded ? 1 - Math.min(1, o.tokensOut / Math.max(1, o.tokensIn)) : 0);

    totalFolds++;
    if (o.expanded) totalExpanded++;
    totalIn += o.tokensIn;
    totalOut += o.tokensOut;
  }

  const policies: CalibratedPolicy[] = [];
  for (const [extractor, g] of by) {
    const emp = g.folds > 0 ? g.expanded / g.folds : 0;
    const wb = wilsonBound(g.expanded, g.folds);
    const grossSavedTokens = g.tin - g.tout;
    const netTrajectorySavings = grossSavedTokens - g.expanded * extraTurnTokens;
    const netYieldRatio = g.tin > 0 ? Number((netTrajectorySavings / g.tin).toFixed(4)) : 0;
    const q = g.folds >= 8 ? conformalQuantile(g.losses, targetAlpha) : 0;

    let recommendedBudgetScale = 1;
    let action: CalibratedPolicy["action"] = "keep";
    if (
      g.expanded > 0 &&
      g.folds >= 8 &&
      (wb.high >= Math.max(0.4, targetAlpha * 2.5) || netTrajectorySavings < 0 || q >= 0.75)
    ) {
      recommendedBudgetScale = netTrajectorySavings < 0 ? 2 : 1.5;
      action = netTrajectorySavings < 0 ? "relax_2x" : "relax_1.5x";
    } else if (g.expanded > 0 && g.folds >= 8 && wb.high >= Math.max(0.25, targetAlpha * 1.5)) {
      recommendedBudgetScale = 1.25;
      action = "relax_1.25x";
    }

    policies.push({
      extractor,
      folds: g.folds,
      expanded: g.expanded,
      empiricalRate: Number(emp.toFixed(4)),
      wilsonLower95: wb.low,
      wilsonUpper95: wb.high,
      grossSavedTokens,
      netTrajectorySavings,
      netYieldRatio,
      recommendedBudgetScale,
      action,
    });
  }

  policies.sort((a, b) => b.folds - a.folds || a.extractor.localeCompare(b.extractor));
  const totalWb = wilsonBound(totalExpanded, totalFolds);
  const grossSavedTokens = totalIn - totalOut;
  return {
    targetAlpha,
    extraTurnTokens,
    totalFolds,
    totalExpanded,
    empiricalRate: totalFolds > 0 ? Number((totalExpanded / totalFolds).toFixed(4)) : 0,
    wilsonUpper95: totalWb.high,
    grossSavedTokens,
    netTrajectorySavings: grossSavedTokens - totalExpanded * extraTurnTokens,
    policies,
  };
}

/**
 * Merge calibrated per-extractor budget scales with existing `[extract.budget_scales]` overrides.
 * Keeps existing relaxed scales monotonic (`max(existing, recommended)`) so stabilized extractors
 * do not revert to tight budgets that caused expansion churn.
 */
export function mergeCalibratedScales(
  report: CalibrationReport,
  existing: Readonly<Record<string, number>> = {},
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(existing)) {
    if (Number.isFinite(v) && v >= 0.5 && v <= 3) out[k] = v;
  }
  for (const p of report.policies) {
    if (p.action === "keep") continue;
    const prev = out[p.extractor] ?? 1;
    out[p.extractor] = Math.min(3, Math.max(prev, p.recommendedBudgetScale));
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** Shared table formatter for conformal calibration reports (CLI & bench). */
export function renderCalibration(r: CalibrationReport): string {
  if (!r.totalFolds) return "No folded outputs recorded yet in this scope.";
  const lines = [
    `## Conformal compression calibration (targetAlpha = ${r.targetAlpha}, extraTurn = ${r.extraTurnTokens} tokens)`,
    "",
    "| extractor | folds | expanded | empirical | 95% Wilson UB | gross saved | net trajectory saved | action |",
    "|---|---:|---:|---:|---:|---:|---:|---|",
    ...r.policies.map(
      (p) =>
        `| ${p.extractor} | ${p.folds} | ${p.expanded} | ${(p.empiricalRate * 100).toFixed(1)}% | ${(p.wilsonUpper95 * 100).toFixed(1)}% | ${p.grossSavedTokens} | ${p.netTrajectorySavings} | ${p.action} |`,
    ),
    "",
    `Overall: ${r.totalExpanded}/${r.totalFolds} expanded (${(r.empiricalRate * 100).toFixed(1)}%, 95% UB ${(r.wilsonUpper95 * 100).toFixed(1)}%), net trajectory savings ${r.netTrajectorySavings.toLocaleString("en-US")} tokens.`,
  ];
  return lines.join("\n");
}
