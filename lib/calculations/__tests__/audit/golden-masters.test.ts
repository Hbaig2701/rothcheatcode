/**
 * Phase 7 — Golden masters for the GROWTH and GI engines (production dispatch).
 *
 * Run: npx tsx lib/calculations/__tests__/audit/golden-masters.test.ts
 *
 * report-fixtures.test.ts locks the STANDARD engine (runSimulation). But
 * production routes `fia`/growth products through runGrowthSimulation and GI
 * products through runGuaranteedIncomeSimulation (audit F3). This test locks
 * headline numbers from those PRODUCTION engines (via dispatch) so growth/GI
 * drift fails loudly. Values were captured 2026-06-29 and are certified by the
 * invariant + recompute suites (the engine output is internally consistent and
 * its tax math matches an independent recompute). To intentionally update:
 * run, copy the printed actuals, and note the cause.
 *
 * RE-LOCKED 2026-09-25: the 2026 federal brackets were corrected from the old
 * "~3% estimate" to the published Rev. Proc. 2025-32 figures (MFJ 12% ceiling
 * $96,950 → $100,800, etc.), and the irmaa_threshold exclusion from the
 * self-consistent gross-up was removed. Wider real brackets ⇒ more conversion
 * room, less tax, higher ending wealth — every delta below moves in that
 * direction.
 */

import type { Client } from '../../../types/client';
import { makeClient, dispatch } from './factory';

let passed = 0, failed = 0;
const fails: string[] = [];
function eq(actual: number, expected: number, msg: string) {
  if (actual === expected) { passed++; return; }
  failed++;
  fails.push(`  FAIL ${msg}: expected ${expected} (${(expected / 100).toFixed(2)})  actual ${actual} (${(actual / 100).toFixed(2)})  Δ${actual - expected}`);
}

function summarize(client: Client) {
  const { baseline, formula } = dispatch(client, 2026);
  const bF = baseline[baseline.length - 1];
  const fF = formula[formula.length - 1];
  return {
    baseFinalNetWorth: bF.netWorth,
    baseFinalTraditional: bF.traditionalBalance,
    formulaFinalNetWorth: fF.netWorth,
    formulaFinalRoth: fF.rothBalance,
    totalConversions: formula.reduce((s, y) => s + (y.conversionAmount ?? 0), 0),
    totalTax: formula.reduce((s, y) => s + y.totalTax, 0),
    totalRiderFee: formula.reduce((s, y) => s + (y.riderFee ?? 0), 0),
  };
}

// ---- GROWTH master: high-bonus long-term FIA, MFJ, optimized conversions ----
const growth = summarize(makeClient({
  blueprint_type: 'high-bonus-long-term-growth', bonus_percent: 22, surrender_years: 15,
  filing_status: 'married_filing_jointly', spouse_age: 61, age: 63, end_age: 92, state: 'CA',
  qualified_account_value: 120_000_000, conversion_type: 'optimized_amount', max_tax_rate: 24,
  ssi_annual_amount: 3_600_000, spouse_ssi_payout_age: 67, spouse_ssi_annual_amount: 3_000_000,
}));

// Strategy fields (formula*, totalConversions, totalTax, totalRiderFee) re-locked
// v73 (2026-07-06) for the rider-fee full-term fix (Stephen Gillman / Jorge Tola
// ticket). Previously the 0.95% rider fee was charged ONLY on the shrinking
// un-converted Traditional balance, so this optimized-conversion client (drains
// the IRA fast) barely paid it — totalRiderFee was an absurd $18,702.97 across a
// 15-year 0.95% rider on a $1.2M+ annuity. The fee now applies to the full
// in-annuity account value (Traditional + converted Roth annuity) for the whole
// surrender period → totalRiderFee 1,870,297 → 23,900,823. Those extra fees
// compound out of the annuity, lowering final net worth (574,946,268 →
// 506,892,485) and leaving less to convert (totalConversions 114,310,724 →
// 112,874,098; totalTax 44,576,110 → 43,921,577). Baseline is UNCHANGED (no
// conversions, no rider). Verified: invariants 0 breaches.
//
// formulaFinalNetWorth/Roth + totalRiderFee re-locked v87 (2026-11-02): the
// strategy now pays the IRMAA its conversions cause ($10,711/yr 2028-2030 here,
// $32,133 total) instead of displaying it for free. No outside account, so it
// comes out of the Roth; compounded 25 years net of the rider fee that is the
// −$124,265 (507,778,178 → 495,351,673), and the smaller Roth annuity pays
// less rider fee (23,938,972 → 23,478,553). Baseline UNCHANGED: with SS as the
// only other income the old pro-rata RMD tax equals the new marginal one.
const GROWTH_EXPECTED = {
  baseFinalNetWorth: 556_827_203,
  baseFinalTraditional: 229_665_771,
  formulaFinalNetWorth: 495_351_673,
  formulaFinalRoth: 495_351_673,
  totalConversions: 113_073_067,
  totalTax: 43_718_993,
  totalRiderFee: 23_478_553,
};

// ---- GI master: compound roll-up income, single, deferral to 74 ----
const gi = summarize(makeClient({
  blueprint_type: 'compound-rollup-income', filing_status: 'single', age: 62, end_age: 92, state: 'TX',
  qualified_account_value: 90_000_000, gi_conversion_years: 5, gi_conversion_bracket: 24,
  income_start_age: 74, payout_type: 'individual', ssi_annual_amount: 3_000_000,
}));

// Re-locked v70 (2026-06-30) for the GI engine rework F15/F16/F17. The strategy
// numbers moved (baseline UNCHANGED — only the strategy side was touched):
//   • F15 replaced the flat conversionBracket% conversion tax with the
//     progressive marginal tax. This single TX filer converts ~$180K/yr, whose
//     effective rate (~19%) is below the old flat 24% — so less tax is withheld
//     from the IRA (gross-up path: taxable_accounts=0), MORE is converted
//     (748,857 → 814,597K), totalTax drops (250,341 → 194,014K), and the larger
//     Roth annuity lifts final net worth (3,218,623 → 3,463,649K) and rider fees.
//   • F16 adds income-phase tax on pension/taxable-SS; here it's ~$0 (Roth GI
//     keeps provisional income below the SS threshold for $30K SS, no pension).
//   • F17 (Roth annuity no longer heir-taxed) doesn't move these 4 fields.
// Verified: invariants 0 breaches; the gi-bug-quantify diagnostic ties the new
// conversion + income tax to an independent progressive recompute to the dollar.
// baseFinalNetWorth + totalTax re-locked v71 (2026-07-05): IRMAA 2026 brackets
// corrected to actual CMS figures (Lori Avant ticket). Raised thresholds drop
// this single/TX filer a tier in some years → less lifetime IRMAA (totalTax
// 19,401,440 → 19,330,040) and a slightly higher do-nothing net worth
// (355,548,789 → 355,783,006). Strategy net worth / conversions unchanged.
// formulaFinalNetWorth + totalRiderFee re-locked v94 (2026-12-02): GI IRMAA is
// now PAID by the side whose IRA caused it. This client has no taxable account,
// so the conversions' IRMAA at 65-66 ($5,355.60, $3,895.20) used to clamp at $0
// and go unpaid; it now comes from the Roth before purchase (Roth at 66 lower by
// exactly 535,560 x 1.06 + 389,520), and the age-67 lookback IRMAA comes out of
// the annuity. Smaller annuity -> net worth 3,469,347 -> 3,421,992 and rider fees
// 226,254 -> 223,166. Baseline unchanged (no RMDs before income at 74).
const GI_EXPECTED = {
  baseFinalNetWorth: 356_949_101,
  baseFinalTraditional: 0,
  formulaFinalNetWorth: 342_199_190,
  formulaFinalRoth: 0,
  totalConversions: 81_612_560,
  totalTax: 19_199_774,
  totalRiderFee: 22_316_571,
};

console.log('=== GROWTH actuals ===');
console.log(JSON.stringify(growth, null, 2));
console.log('=== GI actuals ===');
console.log(JSON.stringify(gi, null, 2));

for (const [k, v] of Object.entries(GROWTH_EXPECTED)) eq((growth as any)[k], v, `growth.${k}`);
for (const [k, v] of Object.entries(GI_EXPECTED)) eq((gi as any)[k], v, `gi.${k}`);

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
if (failed > 0) { for (const f of fails) console.error(f); }
process.exit(failed > 0 ? 1 : 0);
