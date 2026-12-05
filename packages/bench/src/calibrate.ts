import { type CalibrationReport, calibrateExtractorPolicies, type FoldObservation } from "@sieve/core";

/**
 * Conformal calibration benchmark: evaluates net trajectory savings after extra-turn expansion
 * tax across extractor regimes and verifies risk-controlled budget scaling decisions.
 */
export function runCalibrationBench(): { report: CalibrationReport; passed: boolean } {
  const obs: FoldObservation[] = [
    // json: high yield, rare expansions -> keep 1.0x
    ...Array.from({ length: 24 }, (_, i) => ({
      extractor: "json",
      tokensIn: 14_000,
      tokensOut: 900,
      expanded: i === 20,
    })),
    // logs: strong compression, 2 expansions in 20 -> keep 1.0x
    ...Array.from({ length: 20 }, (_, i) => ({
      extractor: "logs",
      tokensIn: 9_000,
      tokensOut: 600,
      expanded: i % 10 === 0,
    })),
    // overly aggressive needle-heavy prose: frequent re-fetches -> relax 1.5x or 2x
    ...Array.from({ length: 12 }, (_, i) => ({
      extractor: "prose-tight",
      tokensIn: 3_500,
      tokensOut: 1_100,
      expanded: i < 7,
    })),
  ];

  const report = calibrateExtractorPolicies(obs, { targetAlpha: 0.15, extraTurnTokens: 2_200 });
  const json = report.policies.find((p) => p.extractor === "json");
  const prose = report.policies.find((p) => p.extractor === "prose-tight");
  const passed =
    !!json &&
    json.action === "keep" &&
    json.netTrajectorySavings > 250_000 &&
    !!prose &&
    prose.recommendedBudgetScale >= 1.5 &&
    report.netTrajectorySavings > 0;
  return { report, passed };
}
