import type { Client } from '@/lib/types/client';
import { resolveHeirTaxRate } from './utils/heir-rate';
import { withExactBirthDates } from './utils/age';
import { withResolvedStateTaxRate } from './utils/state-rate';
import type { SimulationInput, SimulationResult, YearlyResult } from './types';
import { runBaselineScenario } from './scenarios/baseline';
import { runFormulaScenario } from './scenarios/formula';

/**
 * Default heir tax rate per specification (40%)
 * Combined federal + state tax on inherited traditional IRA
 */
const DEFAULT_HEIR_TAX_RATE = 40;

/**
 * Find the tax-payback age: the first year where the strategy's cumulative
 * tax paid to date drops to or below the baseline's cumulative tax paid.
 *
 * In plain terms: how long until the annual tax savings from Roth conversion
 * (smaller RMDs, lower bracket, less SS torpedo, less IRMAA) have repaid
 * the upfront conversion tax. Returns null if the strategy never catches
 * up within the projection window.
 *
 * This is what advisors and clients mean by "breakeven" — an investment
 * payback period. Replaces a prior legacy-to-heirs definition that gave
 * breakeven in year 1 for any client where heir tax > conversion tax,
 * which was mathematically correct but practically useless.
 */
function calculateBreakEvenAge(
  baseline: YearlyResult[],
  formula: YearlyResult[],
): number | null {
  let baseCum = 0;
  let stratCum = 0;
  // "Tax payback" = the strategy first pays MORE cumulative tax (the upfront
  // conversion cost) and only later recovers. Report the recovery year, and ONLY
  // once it has actually gone behind — otherwise pre-conversion years, where both
  // sides pay identical tax, trivially satisfy stratCum <= baseCum and report a
  // nonsensical break-even at the very start of the projection (e.g. a client
  // whose conversions don't begin until their wages stop — was firing at age 62).
  let everBehind = false;
  const n = Math.min(baseline.length, formula.length);
  for (let i = 0; i < n; i++) {
    baseCum += baseline[i].totalTax || 0;
    stratCum += formula[i].totalTax || 0;
    if (stratCum > baseCum) {
      everBehind = true;
    } else if (everBehind) {
      return formula[i].age;
    }
  }
  return null;
}

/**
 * Calculate lifetime tax savings (baseline taxes - formula taxes)
 */
function calculateTaxSavings(baseline: YearlyResult[], formula: YearlyResult[]): number {
  const baselineTotalTax = baseline.reduce((sum, y) => sum + y.totalTax, 0);
  const formulaTotalTax = formula.reduce((sum, y) => sum + y.totalTax, 0);
  return baselineTotalTax - formulaTotalTax;
}

/**
 * Calculate legacy/inheritance values and heir benefit
 *
 * Per specification:
 * - Traditional IRA: Heirs pay heir_tax_rate (default 40%)
 * - Roth IRA: Heirs pay $0 (tax-free inheritance)
 */
function calculateLegacy(
  finalBalance: number,
  accountType: 'traditional' | 'roth',
  heirTaxRate: number
): { grossLegacy: number; taxOnLegacy: number; netLegacy: number } {
  if (accountType === 'roth') {
    return {
      grossLegacy: finalBalance,
      taxOnLegacy: 0,
      netLegacy: finalBalance
    };
  } else {
    const taxOnLegacy = Math.round(finalBalance * heirTaxRate);
    return {
      grossLegacy: finalBalance,
      taxOnLegacy,
      netLegacy: finalBalance - taxOnLegacy
    };
  }
}

/**
 * Calculate heir benefit (tax savings for heirs)
 *
 * Per specification:
 * - Baseline: Traditional IRA taxed at heir_tax_rate
 * - Formula: Roth IRA tax-free, Traditional IRA remainder taxed
 */
function calculateHeirBenefit(
  baseline: YearlyResult[],
  formula: YearlyResult[],
  heirTaxRate?: number,
  heirBracket?: string
): number {
  const lastBaseline = baseline[baseline.length - 1];
  const lastFormula = formula[formula.length - 1];

  // heir_tax_rate if set, else the legacy heir_bracket, else 40% — shared with
  // the post-engine overlays (QLAC) via resolveHeirTaxRate so they agree.
  const heirRate = resolveHeirTaxRate({ heir_tax_rate: heirTaxRate, heir_bracket: heirBracket });

  // Baseline legacy calculation
  // All traditional IRA balance is taxed to heirs
  const baselineLegacy = calculateLegacy(lastBaseline.traditionalBalance, 'traditional', heirRate);

  // Formula legacy calculation
  // Traditional IRA remainder taxed, Roth is tax-free
  const formulaTraditionalLegacy = calculateLegacy(lastFormula.traditionalBalance, 'traditional', heirRate);
  const formulaRothLegacy = calculateLegacy(lastFormula.rothBalance, 'roth', heirRate);

  // Heir benefit = baseline heir tax - formula heir tax
  const baselineHeirTax = baselineLegacy.taxOnLegacy;
  const formulaHeirTax = formulaTraditionalLegacy.taxOnLegacy + formulaRothLegacy.taxOnLegacy;

  return baselineHeirTax - formulaHeirTax;
}

/**
 * Calculate summary metrics per specification
 */
export interface SummaryMetrics {
  distributions: {
    baseline: number;
    formula: number;
    baselineTax: number;
    formulaTax: number;
    baselineAfterTax: number;
    formulaAfterTax: number;
  };
  irmaa: {
    baseline: number;
    formula: number;
  };
  heirs: {
    baselineGross: number;
    formulaGross: number;
    baselineTax: number;
    formulaTax: number;
    baselineNet: number;
    formulaNet: number;
  };
  wealth: {
    baselineTotalDist: number;
    formulaTotalDist: number;
    baselineTotalCosts: number;
    formulaTotalCosts: number;
    baselineLifetimeWealth: number;
    formulaLifetimeWealth: number;
    increaseAmount: number;
    increasePercentage: number;
  };
}

function calculateSummaryMetrics(
  baseline: YearlyResult[],
  formula: YearlyResult[],
  heirTaxRate: number
): SummaryMetrics {
  const heirRate = heirTaxRate / 100;

  // Sum distributions
  const baselineDistributions = baseline.reduce((sum, y) => sum + y.rmdAmount, 0);
  const formulaDistributions = formula.reduce((sum, y) => sum + y.conversionAmount, 0);

  // Sum taxes on distributions
  const baselineDistTax = baseline.reduce((sum, y) => sum + y.federalTax + y.stateTax, 0);
  const formulaDistTax = formula.reduce((sum, y) => sum + y.federalTax + y.stateTax, 0);

  // After-tax distributions (received by client)
  // For baseline: RMDs after tax are what client receives
  // For formula: conversions are not "received" - they're moved to Roth
  const baselineAfterTaxDist = baselineDistributions - baselineDistTax;
  const formulaAfterTaxDist = 0; // Formula: all converted, nothing received during conversion

  // IRMAA totals
  const baselineIRMAA = baseline.reduce((sum, y) => sum + y.irmaaSurcharge, 0);
  const formulaIRMAA = formula.reduce((sum, y) => sum + y.irmaaSurcharge, 0);

  // Final balances
  const lastBaseline = baseline[baseline.length - 1];
  const lastFormula = formula[formula.length - 1];

  // Legacy calculations
  const baselineFinal = lastBaseline.traditionalBalance + lastBaseline.rothBalance;
  const formulaFinal = lastFormula.traditionalBalance + lastFormula.rothBalance;

  // For baseline, all is traditional (taxed to heirs)
  const baselineLegacyTax = Math.round(lastBaseline.traditionalBalance * heirRate);
  const baselineLegacyNet = baselineFinal - baselineLegacyTax;

  // For formula, traditional is taxed, Roth is tax-free
  const formulaLegacyTax = Math.round(lastFormula.traditionalBalance * heirRate);
  const formulaLegacyNet = formulaFinal - formulaLegacyTax;

  // Total distributions (client + heirs)
  const baselineTotalDist = baselineDistributions + baselineFinal;
  const formulaTotalDist = formulaDistributions + formulaFinal;

  // Total costs
  const baselineTotalCosts = baselineDistTax + baselineLegacyTax + baselineIRMAA;
  const formulaTotalCosts = formulaDistTax + formulaLegacyTax + formulaIRMAA;

  // Lifetime wealth = Total distributions - Total costs
  const baselineWealth = baselineTotalDist - baselineTotalCosts;
  const formulaWealth = formulaTotalDist - formulaTotalCosts;

  // Difference
  const wealthIncrease = formulaWealth - baselineWealth;
  const wealthIncreasePct = baselineWealth > 0
    ? Math.round((wealthIncrease / baselineWealth) * 100)
    : 0;

  return {
    distributions: {
      baseline: baselineDistributions,
      formula: formulaDistributions,
      baselineTax: baselineDistTax,
      formulaTax: formulaDistTax,
      baselineAfterTax: baselineAfterTaxDist,
      formulaAfterTax: formulaAfterTaxDist
    },
    irmaa: {
      baseline: baselineIRMAA,
      formula: formulaIRMAA
    },
    heirs: {
      baselineGross: baselineFinal,
      formulaGross: formulaFinal,
      baselineTax: baselineLegacyTax,
      formulaTax: formulaLegacyTax,
      baselineNet: baselineLegacyNet,
      formulaNet: formulaLegacyNet
    },
    wealth: {
      baselineTotalDist,
      formulaTotalDist,
      baselineTotalCosts,
      formulaTotalCosts,
      baselineLifetimeWealth: baselineWealth,
      formulaLifetimeWealth: formulaWealth,
      increaseAmount: wealthIncrease,
      increasePercentage: wealthIncreasePct
    }
  };
}

/**
 * Run full simulation comparing Baseline vs Formula scenarios
 */
/**
 * Headline metrics for an arbitrary (baseline, formula) pair — see
 * computeGrowthSummaryMetrics for why the projections route recomputes them.
 */
export function computeStandardSummaryMetrics(
  client: Client,
  baseline: YearlyResult[],
  formula: YearlyResult[],
): Pick<SimulationResult, 'breakEvenAge' | 'totalTaxSavings' | 'heirBenefit'> {
  return {
    breakEvenAge: calculateBreakEvenAge(baseline, formula),
    totalTaxSavings: calculateTaxSavings(baseline, formula),
    heirBenefit: calculateHeirBenefit(baseline, formula, client.heir_tax_rate, client.heir_bracket),
  };
}

export function runSimulation(input: SimulationInput): SimulationResult {
  const { client, startYear, endYear } = input;
  const projectionYears = endYear - startYear + 1;

  const baseline = runBaselineScenario(client, startYear, projectionYears);
  const formula = runFormulaScenario(client, startYear, projectionYears);

  return { baseline, formula, ...computeStandardSummaryMetrics(client, baseline, formula) };
}

/**
 * Run simulation and get summary metrics
 */
export function runSimulationWithMetrics(input: SimulationInput): {
  result: SimulationResult;
  metrics: SummaryMetrics;
} {
  const result = runSimulation(input);

  // Get heir tax rate (default 40%)
  const heirTaxRate = input.client.heir_tax_rate ??
    (input.client.heir_bracket ? parseInt(input.client.heir_bracket, 10) : DEFAULT_HEIR_TAX_RATE);

  const metrics = calculateSummaryMetrics(result.baseline, result.formula, heirTaxRate);

  return { result, metrics };
}

/**
 * Create simulation input from client data.
 * Supports both new Formula form (age + end_age) and legacy form (projection_years).
 * Optionally attaches a custom product row so the engine resolver can overlay
 * its config on the system preset (see lib/calculations/resolvers/product-resolver.ts).
 */
export function createSimulationInput(
  client: Client,
  customProduct?: import("@/lib/products/types").CustomProductRow | null
): SimulationInput {
  const currentYear = new Date().getFullYear();
  client = withResolvedStateTaxRate(withExactBirthDates(client, currentYear));

  // Calculate projection years: prefer (end_age - age) if both are available
  let projectionYears: number;
  if (client.age && client.end_age) {
    projectionYears = client.end_age - client.age;
  } else {
    projectionYears = client.projection_years ?? 30;
  }

  // endYear is INCLUSIVE in the engine convention: all three engines compute
  // (endYear - startYear + 1) to get the number of years to project. Without
  // the -1 here, a client with age=70 + end_age=100 would produce 31 rows
  // (ages 71-101) instead of the intended 30 (ages 71-100), pushing the
  // final-year numbers one year past the requested horizon.
  return {
    client,
    startYear: currentYear,
    endYear: currentYear + projectionYears - 1,
    customProduct: customProduct ?? null,
  };
}

// Re-export for convenience
export { calculateLegacy, calculateSummaryMetrics };
