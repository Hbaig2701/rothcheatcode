/**
 * Marginal RMD tax — the federal+state tax dollars actually CAUSED by the RMDs,
 * isolated from the background tax that the client would owe regardless on SS,
 * pension, wages, etc.
 *
 * For each year with an RMD, re-runs the tax calculation as if the RMD weren't
 * taken (just SS + other income + tax-exempt) and takes the difference vs the
 * year's actual federal+state tax. The sum across years isolates the tax cost
 * of the forced distribution.
 *
 * Used wherever a surface labels a number as "Tax on RMDs" — keeps that label
 * honest. Without this isolation, "Tax on RMDs" surfaces show the year/lifetime
 * total fed+state, which silently includes tax on SS and other income — that's
 * the asymmetry advisors keep catching.
 *
 * Lives in this shared lib so the PDF route, the in-app dashboard, and any
 * future surface use the SAME computation. Drift between surfaces is the
 * structural problem we keep getting bitten by.
 */
import { calculateFederalTax } from "./modules/federal-tax";
import { calculateStateTax } from "./modules/state-tax";
import { computeTaxableIncomeWithSS } from "./tax-helpers";
import { getStandardDeduction } from "@/lib/data/standard-deductions";
import { getTaxExemptIncomeForYear, getPreferentialIncomeForYear } from "./utils/income";
import type { YearlyResult } from "./types";
import { withResolvedStateTaxRate } from './utils/state-rate';

interface ClientLike {
  filing_status: string;
  state?: string | null;
  state_tax_rate?: number | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tax_exempt_non_ssi?: any;
}

/**
 * @param years Per-year projection rows (baseline_years or blueprint_years).
 * @param client The client record (needs filing_status, state, state_tax_rate,
 *   tax_exempt_non_ssi).
 * @returns Total marginal RMD tax across the projection, in cents.
 */
export function computeMarginalRMDTax(
  years: YearlyResult[],
  client: ClientLike
): number {
  const stateTaxRateOverride =
    // Blank rate → the form's default, same as the engines (utils/state-rate.ts),
    // so this display line matches the projection it explains.
    (withResolvedStateTaxRate({ state: client.state ?? '', state_tax_rate: client.state_tax_rate ?? null }).state_tax_rate ?? 0) / 100;

  let total = 0;
  for (const year of years) {
    const rmd = year.rmdAmount ?? 0;
    if (rmd <= 0) continue;

    const taxWithRMD = (year.federalTax ?? 0) + (year.stateTax ?? 0);

    // Recompute tax assuming no RMD this year. otherIncome on the engine row
    // already EXCLUDES the RMD (RMD is summed in separately as grossTaxableIncome
    // inside the engine). We DO add back any Roth conversion for the year: the
    // year's actual tax (taxWithRMD) includes conversion tax, so to isolate the
    // RMD's marginal cost the "without RMD" picture must still stack on the
    // conversion — otherwise a year with both an RMD and a conversion (a strategy
    // still converting past age 73) wrongly attributes the conversion's tax to
    // "Tax on RMDs". Conversion is $0 on baseline_years, so those are unchanged.
    const conversionAmount = year.conversionAmount ?? 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const preferentialNonSSI = getPreferentialIncomeForYear(client as any, year.year);
    const taxExemptNonSSI = preferentialNonSSI + getTaxExemptIncomeForYear(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client as any,
      year.year,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (client as any).tax_exempt_non_ssi ?? 0
    );
    const deductions =
      year.standardDeduction ??
      getStandardDeduction(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (year.filingStatus ?? client.filing_status) as any,
        year.age,
        year.spouseAge ?? undefined,
        year.year
      );

    const taxInfoNoRMD = computeTaxableIncomeWithSS({
      otherIncome: (year.otherIncome ?? 0) + conversionAmount,
      ssBenefits: year.ssIncome ?? 0,
      taxExemptInterest: taxExemptNonSSI,
      deductions,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      filingStatus: (year.filingStatus ?? client.filing_status) as any,
      age: year.age,
      spouseAge: year.spouseAge ?? undefined,
      taxYear: year.year,
    });

    const fedNoRMD = calculateFederalTax({
      taxableIncome: taxInfoNoRMD.taxableIncome,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      filingStatus: (year.filingStatus ?? client.filing_status) as any,
      taxYear: year.year,
    }).totalTax;

    const stateNoRMD = calculateStateTax({
      taxableIncome: taxInfoNoRMD.taxableIncome,
      state: client.state ?? "",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      filingStatus: (year.filingStatus ?? client.filing_status) as any,
      overrideRate: stateTaxRateOverride,
    }).totalTax;

    const taxWithoutRMD = fedNoRMD + stateNoRMD;
    total += Math.max(0, taxWithRMD - taxWithoutRMD);
  }
  return total;
}
