/**
 * Column Definitions for Adjustable Projection Tables
 *
 * Centralized registry of all available columns with metadata for:
 * - Display labels and descriptions
 * - Formatting (currency, percent, number)
 * - Product type visibility (Growth FIA, GI, or both)
 * - Default visibility and widths
 * - Category grouping for modal UI
 */

export type ColumnCategory =
  | 'core'           // Year, Age (always frozen)
  | 'balances'       // Account balances (BOY, EOY)
  | 'growth'         // Growth/interest, bonuses
  | 'distributions'  // RMD, conversions
  | 'income'         // SS, pension, other income
  | 'taxes'          // Tax calculations, MAGI, AGI, brackets
  | 'irmaa'          // IRMAA tier and surcharge
  | 'product'        // FIA-specific (bonus, surrender)
  | 'gi-income';     // GI-specific (rider, payouts)

export interface ColumnDefinition {
  id: string;                              // Maps to YearlyResult field
  label: string;                           // Display name
  category: ColumnCategory;                // For grouping in modal
  description?: string;                    // Tooltip/help text
  formatter: (value: any) => string;       // Display formatter
  // Optional: derive the displayed value from the whole row instead of row[id].
  // Used e.g. by "Other Income" to subtract out the external-RMD breakout so it
  // isn't double-shown alongside the "RMD (External)" column. Falls back to
  // row[id] when absent, so cached rows lacking the extra field are unaffected.
  accessor?: (row: Record<string, any>) => any;
  frozen?: boolean;                        // Cannot be deselected (Year, Age)
  /**
   * NOT WIRED UP. The visible set comes from DEFAULT_PRESETS (presets.ts) via
   * storage.ts's fallback chain (per-client saved → user default → preset).
   * The only reader is getDefaultVisibleColumns() below, which has no callers.
   * Changing this flag does NOT change what an advisor sees — edit the preset.
   */
  defaultVisible: boolean;
  visibleForProducts: ('growth' | 'gi' | 'all')[];
  defaultWidth?: number;                   // Default column width (px)
  minWidth?: number;                       // Minimum column width (px)
  // Override default alignment. Core columns are left-aligned, others right-aligned (numeric).
  // Use 'left' for text columns in non-core categories like Phase.
  align?: 'left' | 'right';
}

/**
 * Format currency values (in cents) as dollars
 */
function formatCurrency(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const dollars = value / 100;
  return dollars >= 0
    ? `$${dollars.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
    : `-$${Math.abs(dollars).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}

/**
 * Format percentage values
 */
function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)}%`;
}

/**
 * Format plain numbers
 */
function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return String(value);
}

/**
 * Format tier numbers (0-5)
 */
function formatTier(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (value === 0) return 'Standard';
  if (value === 5) return 'Tier 5 (Highest)';
  return `Tier ${value}`;
}

/**
 * Format GI phase values
 */
function formatGIPhase(value: string | null | undefined): string {
  if (!value) return '—';
  const map: Record<string, string> = {
    waiting: 'Wait',
    conversion: 'Convert',
    purchase: 'Purchase',
    deferral: 'Grow',
    income: 'Income',
  };
  return map[value] ?? value;
}

/**
 * Complete column registry (~40 columns)
 */
/**
 * Label for the "Filing Status" column. Shared by the year-by-year table and
 * the chat assistant's get_year_breakdown so both show the same string.
 * `rowStatus` is the engine's per-year stamp (Roth engines, v90+); GI rows have
 * none and fall back to the client's status. A married client's row stamped
 * 'single' is a survivor year after the first death.
 */
export function filingStatusDisplayLabel(
  rowStatus: string | null | undefined,
  clientStatus: string | null | undefined,
): string {
  const label = (s: string | null | undefined) => {
    switch (s) {
      case 'married_filing_jointly': return 'MFJ';
      case 'married_filing_separately': return 'MFS';
      case 'head_of_household': return 'HoH';
      case 'single': return 'Single';
      default: return '—';
    }
  };
  if (rowStatus === 'single' && clientStatus === 'married_filing_jointly') return 'Single (Widow)';
  return label(clientStatus);
}

export const COLUMN_DEFINITIONS: ColumnDefinition[] = [
  // ============================================================
  // CORE (Always Frozen)
  // ============================================================
  {
    id: 'year',
    label: 'Year',
    category: 'core',
    formatter: formatNumber,
    frozen: true,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 80,
    minWidth: 60,
  },
  {
    id: 'age',
    label: 'Age',
    category: 'core',
    formatter: formatNumber,
    frozen: true,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 70,
    minWidth: 60,
  },
  {
    id: 'spouseAge',
    label: 'Spouse Age',
    category: 'core',
    formatter: (v) => v ? formatNumber(v) : '—',
    frozen: true,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 110,
    minWidth: 90,
  },
  {
    id: 'filingStatus',
    label: 'Filing Status',
    category: 'core',
    description: 'Filing status for the projection year. Mostly informational, but when widow analysis is enabled this column switches from MFJ to "Single (Widow)" in the first-death year — useful for explaining why baseline RMDs jump in tax that year. The engine stamps each row with the status it taxed under; the label comes from filingStatusDisplayLabel().',
    formatter: (v) => (typeof v === 'string' ? v : '—'),
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 100,
  },

  // ============================================================
  // BALANCES (Account Values)
  // ============================================================
  {
    id: 'traditionalBalance',
    label: 'Traditional IRA (EOY)',
    category: 'balances',
    description: 'End-of-year Traditional IRA balance after distributions, conversions, and growth. In the baseline, this shrinks as RMDs are taken. In the strategy, it decreases faster due to Roth conversions.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['growth'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'traditionalBOY',
    label: 'Traditional BOY',
    category: 'balances',
    description: 'Beginning-of-year Traditional IRA balance before any distributions, conversions, or growth are applied for that year.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'rothBalance',
    label: 'Roth IRA (EOY)',
    category: 'balances',
    description: 'End-of-year Roth IRA balance. Grows tax-free and is not subject to RMDs. In the strategy, this increases as conversions move money from Traditional to Roth.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 110,
  },
  {
    id: 'rothBOY',
    label: 'Roth BOY',
    category: 'balances',
    description: 'Beginning-of-year Roth IRA balance before any new conversions or growth are applied for that year.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 110,
  },
  {
    id: 'taxableBalance',
    label: 'Taxable Account (EOY)',
    category: 'balances',
    description: "Taxable account balance. In the baseline, this accumulates after-tax RMD proceeds. In the strategy, it also carries the cumulative \"Held-Back RMD Advantage\" (see that column) when a held-back IRA is set — the extra after-tax money the strategy keeps because the held-back RMDs are taxed at a lower marginal rate.",
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'taxableBOY',
    label: 'Taxable BOY',
    category: 'balances',
    description: 'Beginning-of-year taxable account balance before any new deposits, withdrawals, or growth are applied.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'netWorth',
    label: 'Net Worth',
    category: 'balances',
    description: 'Total net worth across all accounts (Traditional + Roth + Taxable, plus the QLAC death benefit when the client holds a QLAC). This is the combined value your client controls at end of year.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 120,
  },
  {
    id: 'heldBackResidual',
    label: 'Held-Back RMD Advantage',
    category: 'balances',
    description: "Cumulative after-tax advantage from the client's held-back Traditional IRA (strategy only). Its RMDs are taxed at a LOWER marginal rate under the strategy than under do-nothing (once the converted slice is Roth, there are no forced RMDs stacking underneath), so the client keeps more of each RMD after tax. This running total — reinvested and grown — is already included in the strategy's Taxable Account and Net Worth above; this column breaks it out so you can see it as its own line. The held-back IRA's balance itself is a wash (identical both scenarios) and is not in these figures. $0 on the baseline and whenever there's no held-back IRA.",
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 170,
    minWidth: 120,
  },
  {
    id: 'aumBalance',
    label: 'AUM Bucket',
    category: 'balances',
    description: 'End-of-year balance of the managed brokerage (AUM) portion of the strategy. This is the SUBSET of "Taxable Account" that lives in the AUM bucket — the rest of taxableBalance is the client\'s original taxable account plus any conversion-tax flows. Empty/$0 when AUM split allocation is not enabled.',
    formatter: (v) => v != null ? formatCurrency(v) : '—',
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },

  // ============================================================
  // GROWTH & INTEREST
  // ============================================================
  {
    id: 'traditionalGrowth',
    label: 'Traditional Growth',
    category: 'growth',
    description: 'Annual growth earned on the Traditional IRA. Calculated as (Balance after distributions) x Rate of Return. Growth is tax-deferred until withdrawn.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 160,
    minWidth: 120,
  },
  {
    id: 'rothGrowth',
    label: 'Roth Growth',
    category: 'growth',
    description: 'Annual growth earned on the Roth IRA. Calculated as (Balance after conversions) x Rate of Return. This growth is completely tax-free.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 120,
  },
  {
    id: 'taxableGrowth',
    label: 'Taxable Growth',
    category: 'growth',
    description: 'Annual growth earned on the taxable account. Only applies in the baseline when RMDs are reinvested. In the strategy, this is typically $0 since the taxable account only tracks tax payments.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },

  // ============================================================
  // DISTRIBUTIONS & CONVERSIONS
  // ============================================================
  {
    id: 'rmdAmount',
    label: 'RMD',
    category: 'distributions',
    description: 'Required Minimum Distribution. The IRS-mandated annual withdrawal from a Traditional IRA starting at age 73. Calculated using IRS Uniform Lifetime Table divisors applied to the prior year-end balance.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 120,
    minWidth: 90,
  },
  {
    id: 'qlacPayout',
    label: 'QLAC Income',
    category: 'distributions',
    description: "Gross income paid this year by the client's QLAC (Qualified Longevity Annuity Contract). Starts at the QLAC income start age (no later than 85). It's already included in this year's taxable income and taxed in the correct brackets (and counts toward IRMAA); this column breaks it out. Only on the side that holds the QLAC — the strategy, or both sides when \"Client already owns this QLAC\" is on.",
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 100,
  },
  {
    id: 'qlacDeathBenefit',
    label: 'QLAC Death Benefit',
    category: 'balances',
    description: "End-of-year return-of-premium value of the QLAC: the premium minus all income paid so far (floored at $0; always $0 for a Life Only contract). Heirs inherit this pre-tax, so it's taxed at the heir rate like a Traditional balance. Included in Net Worth as its own bucket.",
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 110,
  },
  {
    id: 'qlacReinvested',
    label: 'QLAC Income Banked',
    category: 'balances',
    description: "Running balance of the QLAC's after-tax income kept per the RMD Treatment setting (Reinvested grows at the comparison rate, Cash accumulates flat, Spent stays $0). Already folded into this year's Taxable Balance and Net Worth — shown here so you can see how much of the taxable account came from QLAC payouts.",
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 110,
  },
  {
    id: 'externalRmd',
    label: 'RMD (External)',
    category: 'distributions',
    description: "RMD taken from the client's held-back Traditional IRA — the IRA outside this annuity (entered under \"RMDs Handled Externally\"). It's already included in this year's taxable income and taxed in the correct brackets; this column just breaks it out so you can see the external RMD as an RMD.",
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 100,
  },
  {
    id: 'conversionAmount',
    label: 'Conversion',
    category: 'distributions',
    description: 'Amount converted from Traditional IRA to Roth IRA this year. The conversion is sized to fill up to the target federal tax bracket ceiling, minimizing the tax cost of each conversion.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 110,
  },
  {
    // Combined federal + state tax attributable to the conversion. Deliberately
    // mirrors Story Mode's "Tax on Conversion", which sums exactly these two
    // engine fields (story-generator.ts) — so the table and the story can never
    // disagree. The pre-existing 'federalTaxOnConversions' column is federal
    // ONLY and there was no column at all for the state half, so an advisor in a
    // taxed state reading that column saw a conversion cost well below the real
    // one (e.g. CA at 9.3%). Requested by Greg Stopp, Aug 2026.
    id: 'taxOnConversions',
    label: 'Tax on Conversion',
    category: 'distributions',
    description: 'Total tax attributable to the Roth conversion this year — federal plus state. This is the same figure Story Mode shows as "Tax on Conversion". In a state with no income tax it equals the "Fed Tax (Conversions)" column; elsewhere it is higher. Note: when tax is paid from the IRA, the tax on the gross-up dollars is not included here — see "Total Fed Tax on IRA W/D" for the all-in number.',
    formatter: formatCurrency,
    defaultVisible: true,
    // Growth only. GI already ships 'giConversionTax' ("Conversion Tax"), which
    // the GI engine sets to federalConversionTax + stateConversionTax — the exact
    // value this accessor computes. Verified identical across 137 year-rows on
    // four live GI clients, so exposing both would put two same-named, same-valued
    // columns in one table, with this one on by default.
    visibleForProducts: ['growth'],
    defaultWidth: 160,
    minWidth: 130,
    accessor: (row) =>
      (Number(row.federalTaxOnConversions) || 0) + (Number(row.stateTaxOnConversions) || 0),
  },
  {
    id: 'totalIRAWithdrawal',
    label: 'Total IRA Withdrawal',
    category: 'distributions',
    description: 'Total dollars that physically leave the Traditional IRA this year: the Roth conversion + RMDs/voluntary withdrawals + any conversion tax pulled BEYOND the RMD. When the carrier funds the conversion tax in an RMD year, that tax is withheld from the RMD (already included here), so it is not added on top — this number can be smaller than conversion + RMD + tax. This is the number to give the annuity carrier.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['growth'],
    defaultWidth: 160,
    minWidth: 130,
  },
  {
    id: 'iraWithdrawal',
    label: 'IRA Withdrawal',
    category: 'distributions',
    description: 'Total IRA pulls outside of RMDs and conversions for the year. Combines: (a) advisor-scheduled voluntary withdrawals from the Roth conversion bucket, AND (b) the AUM-engine\'s IRA-to-AUM transfer when AUM split is on. Use the separate "AUM Transfer" column if you need to see just the AUM-side pull. Adds to taxable income; 10% penalty if under 59½ rolls into "Early W/D Penalty".',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 160,
    minWidth: 130,
  },
  {
    id: 'rothWithdrawal',
    label: 'Roth Withdrawal',
    category: 'distributions',
    description: 'Voluntary Roth withdrawal scheduled by the advisor (tax-free, assumes qualified — 5-year rule + age 59½).',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 160,
    minWidth: 130,
  },
  {
    id: 'aumTransfer',
    label: 'AUM Transfer',
    category: 'distributions',
    description: 'IRA-to-AUM pull made by the AUM engine this year. SUBSET of "IRA Withdrawal" — the rest of that column is advisor-scheduled voluntary IRA pulls. Empty when AUM split allocation is not enabled. Each year\'s amount is pendingIRA / yearsRemaining, so the transfer spreads the tax burden evenly even though pendingIRA grows tax-deferred while waiting.',
    formatter: (v) => v != null ? formatCurrency(v) : '—',
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 160,
    minWidth: 130,
  },
  {
    id: 'aumScheduledWithdrawal',
    label: 'AUM Spending W/D',
    category: 'distributions',
    description: 'Advisor-scheduled spending withdrawal absorbed by the AUM brokerage. Fires when client.withdrawals tags an "ira"/"auto" pull but the Roth-side IRA balance is too small to satisfy it (typical at high aum_allocation_percent). Tax treatment is brokerage liquidation: pro-rata between basis (tax-free) and gain (LTCG); the LTCG cost is rolled into "Total Tax". Reduces the AUM bucket balance. NOT subject to the 10% early-withdrawal penalty even under 59½ — the qualified tax was already paid on the IRA→AUM transfer, so the IRS treats this as a sale, not an early IRA distribution.',
    formatter: (v) => v != null && v > 0 ? formatCurrency(v) : '—',
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 170,
    minWidth: 140,
  },
  {
    id: 'iraBasisRecovered',
    label: 'Tax-Free Basis Used',
    category: 'distributions',
    description: 'The part of this year\'s IRA distributions (conversion, RMD, withdrawals and any tax paid from the IRA) that came out tax-free because the client has after-tax basis in the IRA (Form 8606). It is the pro-rata share: remaining basis ÷ (year-end IRA value + this year\'s distributions). Already excluded from AGI and taxable income. $0 when the client has no basis.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 160,
    minWidth: 120,
  },
  {
    id: 'iraBasisRemaining',
    label: 'Remaining IRA Basis',
    category: 'distributions',
    description: 'After-tax basis (Form 8606) still inside the IRA at the end of the year. It goes down by the Tax-Free Basis Used each year and reaches $0 when the IRA is fully drained. $0 when the client has no basis.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 160,
    minWidth: 120,
  },
  {
    id: 'taxesPaidFromIRA',
    label: 'Taxes Paid from IRA',
    category: 'distributions',
    description: 'The federal + state tax on the Roth conversion, funded with IRA dollars — shown NET of any tax credits applied that year, so it reconciles with the "Fed Tax (Conversions)" and total conversion-cost figures elsewhere in the report (before this was shown gross of credits, which made the pages look inconsistent). It does NOT include the Medicare/IRMAA surcharge — that is reported separately, so a "total cost incl. IRMAA" figure will be higher by the IRMAA amount. In an RMD year this tax is withheld from the RMD distribution first (so it is paid from IRA money but does not require pulling extra beyond the RMD); only any shortfall above the after-tax RMD adds to "Total IRA Withdrawal". When the carrier penalty-free cap is active and binding, this is capped at penalty_free_percent × beginning-of-year IRA — any overflow appears in "Conversion Tax (External)" instead.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 170,
    minWidth: 130,
  },
  {
    id: 'taxesPaidExternally',
    label: 'Conversion Tax (External)',
    category: 'distributions',
    description: 'Conversion tax assumed to be paid from external (non-IRA) funds because the carrier penalty-free cap binds. Fires only when respect_penalty_free_limit is on, tax_payment_source is "from IRA", and the year\'s conversion tax exceeds the per-year cap. The conversion itself is unaffected — it\'s an intra-carrier Trad → Roth transfer that doesn\'t count against the carrier\'s withdrawal allowance — only the dollars that physically have to leave the policy to pay tax are restricted.',
    formatter: (v) => v != null && v > 0 ? formatCurrency(v) : '—',
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 190,
    minWidth: 150,
  },

  // ============================================================
  // INCOME
  // ============================================================
  {
    id: 'ssIncome',
    label: 'Social Security',
    category: 'income',
    description: 'Annual Social Security income including cost-of-living adjustments. Included in MAGI for Medicare surcharge (IRMAA) calculations.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'otherIncome',
    // Subtract the external-RMD breakout so RMDs (internal AND external) never
    // appear in Other Income — the external RMD has its own "RMD (External)"
    // column, matching how internal RMDs live only in the RMD column.
    // Same for the QLAC payout — it has its own "QLAC Income" column.
    accessor: (row) => (Number(row.otherIncome) || 0) - (Number(row.externalRmd) || 0) - (Number(row.qlacPayout) || 0),
    label: 'Other Income (All)',
    category: 'income',
    description: 'Total of the non-SSI income taxed as ordinary income this year (pension, rental, dividends & interest, wages, etc.). Capital gains and qualified dividends are not included here: they are taxed separately at the long-term capital gains rate (see their own columns).',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'incomePension',
    label: 'Pension',
    category: 'income',
    description: 'Pension income for this year (from entries labeled as Pension in the Non-SSI income table).',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 100,
  },
  {
    id: 'incomeRental',
    label: 'Rental Income',
    category: 'income',
    description: 'Rental income for this year (from entries labeled as Rental Income in the Non-SSI income table).',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 110,
  },
  {
    id: 'incomeDividends',
    label: 'Dividends & Interest',
    category: 'income',
    description: 'Dividends and interest income for this year.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 170,
    minWidth: 130,
  },
  {
    id: 'incomeCapitalGains',
    label: 'Capital Gains',
    category: 'income',
    description: 'Capital gains income for this year.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 110,
  },
  {
    id: 'incomeQualifiedDividends',
    label: 'Qualified Dividends',
    category: 'income',
    description: 'Qualified dividend income for this year. Taxed at the long-term capital gains rate, separately from ordinary income.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'incomeWages',
    label: 'Wages / Part-Time',
    category: 'income',
    description: 'Part-time work or wage income for this year.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'incomeAnnuity',
    label: 'Annuity Income',
    category: 'income',
    description: 'Non-qualified annuity income for this year.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 110,
  },
  {
    id: 'incomeOther',
    label: 'Other (Uncategorized)',
    category: 'income',
    description: 'Income entries explicitly labeled as "Other" in the Non-SSI income table.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 170,
    minWidth: 130,
  },
  {
    id: 'totalIncome',
    label: 'Total Income',
    category: 'income',
    description: 'Total gross income for the year, including RMDs/conversions, Social Security, pension, and other income. This is the starting point for tax calculations.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 110,
  },

  // ============================================================
  // TAXES
  // ============================================================
  {
    id: 'magi',
    label: 'MAGI',
    category: 'taxes',
    description: 'Modified Adjusted Gross Income. Your total income including tax-exempt interest and Social Security. Medicare uses this number (from 2 years ago) to determine if you owe extra premiums (IRMAA) — a key reason to manage conversion sizes carefully.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 100,
  },
  {
    id: 'agi',
    label: 'AGI',
    category: 'taxes',
    description: 'Adjusted Gross Income. Total taxable income before the standard deduction is applied — includes conversions, RMDs, and other taxable income.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 120,
    minWidth: 100,
  },
  {
    id: 'standardDeduction',
    label: 'Std Deduction',
    category: 'taxes',
    description: 'Standard deduction applied to gross income. Increases at age 65+ for each spouse. Filing status (single vs MFJ) also affects the amount. This reduces taxable income before tax brackets apply. Note: clients 65+ may also get the Senior Deduction (see next column) — AGI minus BOTH deductions gives Taxable Income.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 110,
  },
  {
    id: 'seniorBonusDeduction',
    label: 'Senior Deduction',
    category: 'taxes',
    description: 'Extra deduction for taxpayers 65+ introduced by the One Big Beautiful Bill Act: $6,000 per qualifying person, available 2025–2028 only. It phases out above $75,000 of MAGI (single) or $150,000 (married filing jointly) at 6% of the excess, so higher earners see a reduced amount and it reaches $0 entirely. $0 for anyone under 65 or outside 2025–2028. This is deducted IN ADDITION to the standard deduction: AGI − Std Deduction − Senior Deduction = Taxable Income.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'taxableIncome',
    label: 'Taxable Income',
    category: 'taxes',
    description: 'Taxable income after subtracting the standard deduction from gross income. This is the amount that actually gets taxed at federal bracket rates.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'federalTaxBracket',
    label: 'Tax Bracket',
    category: 'taxes',
    description: 'The highest federal tax bracket reached this year. Conversions are sized to stay within the target bracket — going above it means paying a higher marginal rate on each additional dollar converted.',
    formatter: formatPercent,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 120,
    minWidth: 100,
  },
  {
    id: 'federalTax',
    label: 'Federal Tax',
    category: 'taxes',
    description: 'Total federal income tax owed this year across all income sources (conversions, RMDs, ordinary income). Calculated using progressive bracket rates.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 110,
  },
  {
    id: 'federalTaxOnConversions',
    label: 'Fed Tax (Conversions)',
    category: 'taxes',
    description: 'Federal tax attributable to Roth conversions only. Calculated at the marginal rate — this is the "cost" of converting, which is recovered over time through tax-free Roth growth. Note: this excludes the tax owed on the gross-up dollars when tax_payment_source = "From IRA" — those land in "Fed Tax (Ordinary)" since the gross-up is itself a taxable IRA distribution. Use "Total Fed Tax on IRA Withdrawal" for the combined number.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 170,
    minWidth: 130,
  },
  {
    id: 'federalTaxOnIRAWithdrawal',
    label: 'Total Fed Tax on IRA W/D',
    category: 'taxes',
    description: 'Marginal federal tax owed on the FULL year\'s IRA distribution: conversions + tax-from-IRA gross-up + RMDs + voluntary IRA withdrawals. Computed as the difference between the year\'s federal tax with vs without the IRA distribution. This is the single number an advisor wants when a client asks "what does it cost me in federal tax to pull X out of the IRA this year?" — the existing "Fed Tax (Conversions)" column splits that across two buckets, which is technically correct but confusing.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 200,
    minWidth: 150,
  },
  {
    id: 'federalTaxOnOrdinaryIncome',
    label: 'Fed Tax (Ordinary)',
    category: 'taxes',
    description: 'Federal tax on ordinary income sources like RMDs, guaranteed income payouts, and other non-conversion income. In the baseline, this is the primary tax cost each year.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 160,
    minWidth: 130,
  },
  {
    id: 'earlyWithdrawalPenalty',
    label: 'Early W/D Penalty',
    category: 'taxes',
    description: '10% early withdrawal penalty on IRA distributions used to pay conversion taxes when the client is under 59½. Only applies when taxes are paid from the IRA (internal payment source). The conversion itself is penalty-exempt — only the extra withdrawal to cover taxes triggers the penalty.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 160,
    minWidth: 120,
  },
  {
    id: 'stateTax',
    label: 'State Tax',
    category: 'taxes',
    description: 'Total state income tax. Uses the client\'s state rate (or override if set). Applied to conversions and ordinary income. Some states have no income tax.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 120,
    minWidth: 100,
  },
  {
    id: 'totalTax',
    label: 'Total Tax',
    category: 'taxes',
    description: 'Total tax burden for the year — federal income tax + state income tax + IRMAA Medicare surcharges + 10% early-withdrawal penalty. When AUM split is on, this also includes the AUM bucket\'s ordinary tax + dividend drag + cap-gains turnover. This is the total cost of taxable events this year.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 110,
  },
  {
    id: 'aumTax',
    label: 'AUM Tax',
    category: 'taxes',
    description: 'AUM bucket\'s tax for the year: ordinary income tax on the IRA-to-AUM transfer + annual dividend tax (LTCG rate) + realized cap-gains turnover tax + 10% early-withdrawal penalty if applicable. This number is ALREADY counted in "Federal Tax" + "State Tax" + "Early W/D Penalty" on the same row — the column just isolates the AUM-side portion. Empty when AUM split allocation is not enabled.',
    formatter: (v) => v != null ? formatCurrency(v) : '—',
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 110,
  },

  // ============================================================
  // IRMAA (Medicare Surcharges)
  // ============================================================
  {
    id: 'irmaaTier',
    label: 'IRMAA Tier',
    category: 'irmaa',
    description: 'IRMAA tier based on income from 2 years prior. Standard means no extra Medicare cost. Tiers 1-5 add increasing monthly surcharges to Medicare premiums. Large conversions can push clients into higher tiers.',
    formatter: formatTier,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 130,
    minWidth: 110,
  },
  {
    id: 'irmaaSurcharge',
    label: 'IRMAA Amount',
    category: 'irmaa',
    description: 'Extra annual Medicare premium due to income level. Based on income from 2 years ago. Applies at age 65+. Can range from $0 to over $10,000/year depending on income.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 110,
  },

  // ============================================================
  // PRODUCT-SPECIFIC (Growth FIA)
  // ============================================================
  {
    id: 'rothManagedBalance',
    label: 'Managed Roth',
    category: 'balances',
    description: 'Portion of the Roth balance held in the account you manage, growing at your managed growth rate. Only populated when the AUM allocation\'s destination is "Roth conversion" — the rest of the Roth stays at the annuity rate. It is a subset of the Roth Balance column, not an addition to it.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 140,
    minWidth: 110,
  },
  {
    id: 'advisoryFee',
    label: 'Advisory Fee',
    category: 'growth',
    description: 'Annual advisory fee charged on the money you manage, at end of year: your Advisory Fee rate on the Traditional + Roth + taxable balances, PLUS the AUM Allocation bucket\'s own fee when that split is in use. This is your fee, not the carrier\'s — see Rider Fee for the annuity\'s own charge. It reduces balances and nothing else: advisory fees are not deductible post-TCJA, and a fee paid from an IRA out of its own assets is not a taxable distribution, so it never changes income, MAGI, IRMAA or the brackets. By default the same fee is charged on the do-nothing baseline too, so the comparison still isolates the tax decision. Growth and non-annuity products only.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 130,
    minWidth: 110,
  },
  {
    id: 'productBonusApplied',
    label: 'Product Bonus',
    category: 'product',
    description: 'Product bonus credited by the insurance carrier. For Growth FIA: the upfront premium bonus is credited in year 1 (e.g., 14% × initial deposit), plus any anniversary bonuses on the contract anniversaries that end years 1, 2, 3… — so year 1 shows the premium bonus and the first anniversary bonus combined (11% + 4% × 3 years appears in three rows, not four — add the Premium Bonus and Anniversary Bonus columns to see them separately). For Guaranteed Income, applied once at purchase to the income base and/or account value.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['all'],
    defaultWidth: 140,
    minWidth: 110,
  },
  {
    id: 'premiumBonusApplied',
    label: 'Premium Bonus',
    category: 'product',
    description: 'The upfront premium bonus credited at issue (e.g., 11% × initial deposit). Shows in year 1 only and is already included in year 1\'s Traditional BOY. Together with the Anniversary Bonus column this splits the Product Bonus total by source.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 140,
    minWidth: 110,
  },
  {
    id: 'anniversaryBonusApplied',
    label: 'Anniversary Bonus',
    category: 'product',
    description: 'Anniversary bonus credited on each contract anniversary within the bonus period (e.g., 4% on anniversaries 1, 2 and 3). The first anniversary ends year 1, so a 4% × 3 years bonus shows in years 1, 2 and 3. Includes the bonus on money converted inside the annuity, where the product credits it.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'surrenderChargePercent',
    label: 'Surrender Charge %',
    category: 'product',
    description: 'Current surrender charge percentage if the annuity were liquidated this year. Typically starts at 8-10% and decreases to 0% over the surrender period (usually 7-10 years).',
    formatter: formatPercent,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 160,
    minWidth: 130,
  },
  {
    id: 'surrenderValue',
    label: 'Surrender Value',
    category: 'product',
    description: 'The amount you would actually receive if the annuity were surrendered this year. Equals account value minus surrender charge. Reaches full value once the surrender period ends.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['growth'],
    defaultWidth: 150,
    minWidth: 120,
  },

  // ============================================================
  // GI-SPECIFIC (Guaranteed Income)
  // ============================================================
  {
    id: 'incomeRiderValue',
    label: 'Income Benefit Base',
    category: 'gi-income',
    description: 'The income benefit base used to calculate guaranteed income payouts. Grows during the deferral period via the roll-up rate (not actual account value). Higher benefit base = higher guaranteed income.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['gi'],
    defaultWidth: 180,
    minWidth: 140,
  },
  {
    id: 'accumulationValue',
    label: 'Accumulation Value',
    category: 'gi-income',
    description: 'The actual cash value of the annuity contract. Grows during deferral but decreases during the income phase as payouts are made. Separate from the income benefit base.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['gi'],
    defaultWidth: 170,
    minWidth: 130,
  },
  {
    id: 'incomePayoutAmount',
    label: 'GI Payment',
    category: 'gi-income',
    description: 'Annual guaranteed income payment from the annuity. Calculated as Income Benefit Base x Payout Rate. These payments continue for life even after the accumulation value reaches $0.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['gi'],
    defaultWidth: 140,
    minWidth: 110,
  },
  {
    id: 'riderFee',
    label: 'Rider Fee',
    category: 'gi-income',
    description: 'Annual fee for the guaranteed income rider, charged as a percentage of the accumulation value. This fee is the cost of the income guarantee and reduces the accumulation value each year.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['gi'],
    defaultWidth: 120,
    minWidth: 100,
  },
  {
    id: 'giPhase',
    label: 'Phase',
    category: 'gi-income',
    description: 'Current phase of the GI plan: Convert (strategy only — Roth conversions), Wait (baseline only — pre-purchase), Purchase (buy GI rider), Grow (income base rolls up during deferral), or Income (guaranteed payments begin).',
    formatter: formatGIPhase,
    defaultVisible: true,
    visibleForProducts: ['gi'],
    defaultWidth: 110,
    minWidth: 90,
    align: 'left',
  },
  {
    id: 'giIncomeNet',
    label: 'GI Income (Net)',
    category: 'gi-income',
    description: 'After-tax guaranteed income received this year. For the strategy (Roth GI), this equals the gross payment — all income is tax-free. For the baseline (Traditional GI), this is gross minus federal + state tax.',
    formatter: formatCurrency,
    defaultVisible: true,
    visibleForProducts: ['gi'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'giCumulativeIncome',
    label: 'Cumulative GI Income',
    category: 'gi-income',
    description: 'Lifetime running total of net GI income received. Useful for showing clients how much they have received by any given age, even after their account value depletes.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['gi'],
    defaultWidth: 180,
    minWidth: 140,
  },
  {
    id: 'giRollUpGrowth',
    label: 'Roll-Up Growth',
    category: 'gi-income',
    description: 'Growth added to the income base this year via the roll-up rate (e.g., +8% simple or compound). Only accrues during the deferral phase and on the purchase year. This is a guaranteed growth rate on the income base — not on the actual account value.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['gi'],
    defaultWidth: 150,
    minWidth: 120,
  },
  {
    id: 'giPayoutRate',
    label: 'Payout Rate',
    category: 'gi-income',
    description: 'Payout percentage applied to the income base to calculate the annual GI payment (e.g., 6.60%). Locked in at the start of the income phase and depends on the client\'s age and payout type.',
    formatter: formatPercent,
    defaultVisible: false,
    visibleForProducts: ['gi'],
    defaultWidth: 130,
    minWidth: 100,
  },
  {
    id: 'giConversionTax',
    label: 'Conversion Tax',
    category: 'gi-income',
    description: 'Tax paid during the Roth conversion phase (federal + state combined). This is the one-time cost of the strategy — paid upfront in exchange for tax-free GI income for life. Zero during all non-conversion phases and in the baseline.',
    formatter: formatCurrency,
    defaultVisible: false,
    visibleForProducts: ['gi'],
    defaultWidth: 150,
    minWidth: 120,
  },
];

/**
 * Get column definitions filtered by product type
 */
export function getColumnsForProduct(productType: 'growth' | 'gi'): ColumnDefinition[] {
  return COLUMN_DEFINITIONS.filter(col =>
    col.visibleForProducts.includes(productType) || col.visibleForProducts.includes('all')
  );
}

/**
 * Get default visible columns for a product type.
 * UNUSED — kept for API compatibility. Real default visibility lives in
 * DEFAULT_PRESETS (presets.ts); see the note on ColumnDefinition.defaultVisible.
 */
export function getDefaultVisibleColumns(productType: 'growth' | 'gi'): string[] {
  return getColumnsForProduct(productType)
    .filter(col => col.defaultVisible)
    .map(col => col.id);
}

/**
 * Get column definition by ID
 */
export function getColumnById(id: string): ColumnDefinition | undefined {
  return COLUMN_DEFINITIONS.find(col => col.id === id);
}
