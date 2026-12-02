/**
 * Two v94 fixes (David Abreu / Karen Gervasoni, Dec 2026).
 *
 * Run: npx tsx lib/calculations/__tests__/audit/early-penalty-state-rate.test.ts
 *
 * 1. Early-withdrawal penalty is PAID. Under 60, the 10% penalty on conversion
 *    tax pulled from the IRA used to be added to totalTax but debited from no
 *    balance, so wealth/legacy ignored it. Conservation on a plain no-annuity
 *    IRA (no bonus, no fees, no RMDs before 73):
 *      EOY Traditional = (BOY − IRA outflow − penalty) × (1 + rate)
 *    Both the growth engine and the standard engine (formula.ts). The GI engine
 *    took it only from the taxable account (clamped at $0), so with no brokerage
 *    it was never paid either: EOY Traditional − growth = BOY − outflow − penalty.
 *
 * 6. (below) GI income phase: outside-income tax is paid from that income.
 *
 * 5. (below) GI: each side pays the IRMAA its IRA money causes (and only that).
 *
 * 4. (below) GI: an existing Roth stays outside the annuity on both sides.
 *
 * 3. (below) A net/after-tax baseline withdrawal under 59.5 grosses up for the
 *    10% penalty too, so the client actually nets the target.
 *
 * 2. A blank state_tax_rate gives the same projection as the form's default
 *    rate. The growth strategy used the flat top rate but the baseline used
 *    progressive brackets (CA/NY/NJ), so the two sides taxed the same income
 *    differently. createSimulationInput now resolves the blank rate once.
 */
import { makeClient } from './factory';
import { Reporter } from './assertions';
import { runGrowthSimulation, runSimulation, runGuaranteedIncomeSimulation, createSimulationInput } from '../..';
import { getDefaultStateTaxRate } from '../../../data/states';

const r = new Reporter();
const F = 'early-penalty-state-rate';

// ---- 1. Penalty debited from the IRA ----
for (const engine of ['growth', 'standard'] as const)
  for (const conv of [
    { conversion_type: 'optimized_amount', max_tax_rate: 12 },
    { conversion_type: 'optimized_amount', max_tax_rate: 24 },
    { conversion_type: 'fixed_amount', fixed_conversion_amount: 5_000_000 },
    { conversion_type: 'full_conversion' },
  ] as const) {
    const tag = `${F}/penalty/${engine}/${conv.conversion_type}/${'max_tax_rate' in conv ? conv.max_tax_rate : ''}`;
    const c = makeClient({
      age: 55, state: 'CA', state_tax_rate: 9.3, filing_status: 'married_filing_jointly', spouse_age: 55,
      qualified_account_value: 33_924_235, taxable_accounts: 0, tax_payment_source: 'from_ira',
      ssi_annual_amount: 0, spouse_ssi_annual_amount: 0, end_age: 90,
      blueprint_type: 'none', bonus_percent: 0, rate_of_return: 5.4, baseline_comparison_rate: 5.4, post_contract_rate: 5.4,
      surrender_years: 0, surrender_schedule: null, respect_penalty_free_limit: false, constraint_type: 'bracket_ceiling',
      non_ssi_income: Array.from({ length: 36 }, (_, i) => ({ year: new Date().getFullYear() + i, age: String(55 + i), type: 'other' as const, gross_taxable: 9_300_000, tax_exempt: 0 })),
      ...conv,
    });
    const input = createSimulationInput(c, null);
    const f = (engine === 'growth' ? runGrowthSimulation(input) : runSimulation(input)).formula;
    let sawPenalty = false;
    for (const y of f) {
      if (y.age >= 60 || (y.traditionalBOY ?? 0) <= 0) continue;
      const pen = y.earlyWithdrawalPenalty ?? 0;
      if (pen > 0) sawPenalty = true;
      r.ran();
      const out = y.totalIRAWithdrawal ?? 0;
      const afterOut = Math.max(0, (y.traditionalBOY ?? 0) - out);
      const expected = Math.round(Math.max(0, afterOut - pen) * 1.054);
      if (Math.abs(y.traditionalBalance - expected) > 200) {
        r.record({ fixture: tag, scenario: 'formula', check: 'penalty-debited', year: y.year, expected, actual: y.traditionalBalance });
      }
    }
    r.ran();
    if (!sawPenalty) r.record({ fixture: tag, scenario: 'formula', check: 'penalty-present', actual: 0 });
  }

// ---- 1b. GI engine: penalty paid from the IRA when there's no brokerage ----
for (const bracket of [12, 22, 24]) {
  const tag = `${F}/penalty/gi/${bracket}`;
  const c = makeClient({
    age: 55, blueprint_type: 'flat-rate-compound-income' as never, qualified_account_value: 50_000_000,
    taxable_accounts: 0, tax_payment_source: 'from_ira', state: 'CA', state_tax_rate: 9.3,
    gi_conversion_years: 5, gi_conversion_bracket: bracket, income_start_age: 70, end_age: 90, ssi_annual_amount: 0,
  });
  const f = runGuaranteedIncomeSimulation(createSimulationInput(c, null)).formula;
  let sawPenalty = false;
  for (const y of f) {
    if (y.age >= 60 || (y.conversionAmount ?? 0) <= 0) continue;
    const pen = y.earlyWithdrawalPenalty ?? 0;
    if (pen > 0) sawPenalty = true;
    r.ran();
    const expected = (y.traditionalBOY ?? 0) - (y.totalIRAWithdrawal ?? 0) - pen;
    const actual = y.traditionalBalance - (y.traditionalGrowth ?? 0);
    if (Math.abs(actual - expected) > 200) {
      r.record({ fixture: tag, scenario: 'formula', check: 'gi-penalty-debited', year: y.year, expected, actual });
    }
  }
  r.ran();
  if (!sawPenalty) r.record({ fixture: tag, scenario: 'formula', check: 'penalty-present', actual: 0 });
}

// ---- 1c. GI last conversion year empties the IRA: its penalty comes from the Roth ----
// (no taxable account). EOY Roth = (BOY Roth + conversion) × 1.06 − unpaid penalty.
for (const years of [2, 3]) {  // 4 years: last-year remainder is under the deduction, no tax/penalty
  const tag = `${F}/penalty/gi-last-year/${years}`;
  const c = makeClient({
    age: 55, blueprint_type: 'flat-rate-compound-income' as never, qualified_account_value: 50_000_000,
    taxable_accounts: 0, tax_payment_source: 'from_ira', state: 'CA', state_tax_rate: 9.3, rate_of_return: 6,
    gi_conversion_years: years, gi_conversion_bracket: 24, income_start_age: 70, end_age: 90, ssi_annual_amount: 0,
  });
  const f = runGuaranteedIncomeSimulation(createSimulationInput(c, null)).formula;
  const last = f.filter(y => y.giPhase === 'conversion').at(-1)!;
  const unpaid = (last.earlyWithdrawalPenalty ?? 0) - (last.earlyPenaltyFromIra ?? 0);
  r.ran();
  if (unpaid <= 0) { r.record({ fixture: tag, scenario: 'formula', check: 'last-year-penalty-present', actual: unpaid }); continue; }
  const expected = Math.round(((last.rothBOY ?? 0) + (last.conversionAmount ?? 0)) * 1.06) - unpaid;
  r.ran();
  if (Math.abs(last.rothBalance - expected) > 2)
    r.record({ fixture: tag, scenario: 'formula', check: 'gi-last-year-penalty-from-roth', year: last.year, expected, actual: last.rothBalance });
}

// ---- 1d. GI: a voluntary IRA withdrawal's penalty is not ALSO charged to taxable ----
// Withdrawals are spent gross (penalty inside them) on both sides. Under 60, tax
// from the IRA, before the last conversion year: taxable grows at 6%, less only
// a conversion-tax penalty a drained IRA couldn't cover.
{
  const tag = `${F}/penalty/gi-voluntary-withdrawal`;
  const y0 = new Date().getFullYear();
  const c = makeClient({
    age: 52, blueprint_type: 'flat-rate-compound-income' as never, qualified_account_value: 80_000_000,
    taxable_accounts: 10_000_000, tax_payment_source: 'from_ira', state: 'TX', state_tax_rate: 0, rate_of_return: 6,
    gi_conversion_years: 5, gi_conversion_bracket: 24, income_start_age: 70, end_age: 90, ssi_annual_amount: 0,
    withdrawals: [0, 1, 2, 3].map(i => ({ year: y0 + i, amount: 2_000_000, source: 'ira' })) as never,
  });
  const f = runGuaranteedIncomeSimulation(createSimulationInput(c, null)).formula;
  let sawVoluntary = false;
  for (const y of f.filter(r => r.giPhase === 'conversion').slice(0, -1)) {
    if ((y.iraWithdrawal ?? 0) > 0 && (y.earlyWithdrawalPenalty ?? 0) > (y.earlyPenaltyFromIra ?? 0)) sawVoluntary = true;
    r.ran();
    // Only a conversion-tax penalty the (drained) IRA couldn't cover may hit taxable.
    const voluntaryPen = Math.round((y.iraWithdrawal ?? 0) * 0.10);
    const convPenUnfunded = (y.earlyWithdrawalPenalty ?? 0) - voluntaryPen - (y.earlyPenaltyFromIra ?? 0);
    const expected = Math.round((y.taxableBOY ?? 0) * 1.06) - convPenUnfunded;
    if (Math.abs(y.taxableBalance - expected) > 2)
      r.record({ fixture: tag, scenario: 'formula', check: 'voluntary-penalty-not-double-charged', year: y.year, expected, actual: y.taxableBalance });
  }
  r.ran();
  if (!sawVoluntary) r.record({ fixture: tag, scenario: 'formula', check: 'voluntary-penalty-present', actual: 0 });
}

// ---- 2. Blank state rate == the form's default rate ----
for (const engine of ['growth', 'standard'] as const)
  for (const state of ['CA', 'NY', 'NJ', 'TX', 'GA']) {
    const tag = `${F}/state-rate/${engine}/${state}`;
    const base = { age: 62, state, filing_status: 'married_filing_jointly' as const, spouse_age: 60, qualified_account_value: 100_000_000,
      conversion_type: 'optimized_amount' as const, max_tax_rate: 22, tax_payment_source: 'from_ira' as const, end_age: 90 };
    const run = (rate: number | null) => {
      const input = createSimulationInput(makeClient({ ...base, state_tax_rate: rate }), null);
      return engine === 'growth' ? runGrowthSimulation(input) : runSimulation(input);
    };
    const blank = run(null), explicit = run(getDefaultStateTaxRate(state));
    for (const side of ['baseline', 'formula'] as const) {
      r.ran();
      const a = blank[side].at(-1)!.netWorth, b = explicit[side].at(-1)!.netWorth;
      if (a !== b) r.record({ fixture: tag, scenario: side, check: 'blank-equals-default', expected: b, actual: a });
    }
  }

// ---- 3. Baseline net (after-tax) withdrawal target nets the target under 59.5 ----
// netCash = gross − (totalTax with the pull − totalTax without it); totalTax
// includes the 10% penalty, which the gross-up used to leave out.
for (const age of [52, 57, 63]) {
  const tag = `${F}/net-target/${age}`;
  const y0 = new Date().getFullYear() + 1;
  const base = { age, state: 'CA', state_tax_rate: 9.3, filing_status: 'married_filing_jointly' as const, spouse_age: age,
    qualified_account_value: 100_000_000, end_age: 90, ssi_annual_amount: 0, spouse_ssi_annual_amount: 0 };
  const withW = createSimulationInput(makeClient({ ...base,
    withdrawals: [{ year: y0, amount: 5_000_000, source: 'ira', net: true }] as never }), null);
  const noW = createSimulationInput(makeClient(base), null);
  const a = runGrowthSimulation(withW).baseline.find(y => y.year === y0)!;
  const b = runGrowthSimulation(noW).baseline.find(y => y.year === y0)!;
  const gross = a.iraWithdrawal ?? 0;
  const netCash = gross - ((a.totalTax ?? 0) - (b.totalTax ?? 0));
  r.ran();
  if (Math.abs(netCash - 5_000_000) > 200) r.record({ fixture: tag, scenario: 'baseline', check: 'net-target-met', expected: 5_000_000, actual: netCash });
}

// ---- 4. GI: the existing Roth stays outside the annuity, same on both sides ----
// The strategy used to buy the annuity with the existing Roth too while the
// baseline dropped it ($0 Roth), inflating the result by the whole Roth + bonus.
// Now: purchase amount, death benefit and the strategy-minus-baseline gap are
// the same with or without an existing Roth, and both sides end with the same
// Roth balance.
for (const legacy of [false, true]) {
  const tag = `${F}/gi-existing-roth/${legacy ? 'legacy' : 'income'}`;
  const base = { age: 66, blueprint_type: 'flat-rate-compound-income' as never, qualified_account_value: 100_000_000,
    taxable_accounts: 0, tax_payment_source: 'from_ira' as const, state: 'CA', state_tax_rate: 9.3, bonus_percent: 20,
    gi_conversion_years: 4, gi_conversion_bracket: 24, income_start_age: 75, end_age: 90, ssi_annual_amount: 0, gi_legacy_mode: legacy };
  const runR = (roth: number) => runGuaranteedIncomeSimulation(createSimulationInput(makeClient({ ...base, roth_ira: roth }), null));
  const w = runR(50_000_000), wo = runR(0);
  r.ran();
  if (w.giMetrics.purchaseAmount !== wo.giMetrics.purchaseAmount)
    r.record({ fixture: tag, scenario: 'formula', check: 'purchase-excludes-existing-roth', expected: wo.giMetrics.purchaseAmount, actual: w.giMetrics.purchaseAmount });
  r.ran();
  const dbW = w.giMetrics.yearlyData.at(-1)!.incomeBase, dbWo = wo.giMetrics.yearlyData.at(-1)!.incomeBase;
  if (dbW !== dbWo) r.record({ fixture: tag, scenario: 'formula', check: 'db-excludes-existing-roth', expected: dbWo, actual: dbW });
  r.ran();
  const gapW = w.formula.at(-1)!.netWorth - w.baseline.at(-1)!.netWorth;
  const gapWo = wo.formula.at(-1)!.netWorth - wo.baseline.at(-1)!.netWorth;
  if (gapW !== gapWo) r.record({ fixture: tag, scenario: 'formula', check: 'gap-independent-of-existing-roth', expected: gapWo, actual: gapW });
  r.ran();
  const rothS = w.formula.at(-1)!.rothBalance, rothB = w.baseline.at(-1)!.rothBalance;
  if (rothS !== rothB || rothB <= 50_000_000) r.record({ fixture: tag, scenario: 'baseline', check: 'existing-roth-on-both-sides', expected: rothS, actual: rothB });
}

// ---- 5. GI IRMAA: each side pays the IRMAA its IRA money causes, and only that ----
// (a) A $1 IRA with a pension big enough for IRMAA: no IRA-caused IRMAA, so both
//     sides' taxable accounts must match year for year (the strategy used to pay
//     the pension's IRMAA in its conversion years; the baseline never did).
// (b) Legacy baseline with no other income: all IRMAA is RMD-caused and must be
//     paid: EOY taxable = BOY × 1.06 + RMD − RMD tax − IRMAA.
{
  const tag = `${F}/gi-irmaa/pension-only`;
  const c = makeClient({ age: 66, blueprint_type: 'flat-rate-compound-income' as never, qualified_account_value: 100,
    taxable_accounts: 50_000_000, tax_payment_source: 'from_ira', state: 'TX', state_tax_rate: 0, rate_of_return: 6,
    gi_conversion_years: 3, gi_conversion_bracket: 24, income_start_age: 75, end_age: 90, ssi_annual_amount: 0,
    non_ssi_income: Array.from({ length: 30 }, (_, i) => ({ year: new Date().getFullYear() + i, age: String(66 + i), type: 'pension' as const, gross_taxable: 30_000_000, tax_exempt: 0 })) });
  const res = runGuaranteedIncomeSimulation(createSimulationInput(c, null));
  let sawIrmaa = false;
  for (let i = 0; i < res.formula.length; i++) {
    const s = res.formula[i], b = res.baseline[i];
    if (s.giPhase === 'income' || b.giPhase === 'income') break;
    if ((s.irmaaSurcharge ?? 0) > 0) sawIrmaa = true;
    r.ran();
    if (Math.abs(s.taxableBalance - b.taxableBalance) > 2)
      r.record({ fixture: tag, scenario: 'formula', check: 'no-ira-irmaa-symmetric', year: s.year, expected: b.taxableBalance, actual: s.taxableBalance });
  }
  r.ran();
  if (!sawIrmaa) r.record({ fixture: tag, scenario: 'formula', check: 'irmaa-present', actual: 0 });
}
{
  const tag = `${F}/gi-irmaa/baseline-rmd`;
  const c = makeClient({ age: 74, blueprint_type: 'flat-rate-compound-income' as never, qualified_account_value: 500_000_000,
    taxable_accounts: 10_000_000, tax_payment_source: 'from_ira', state: 'TX', state_tax_rate: 0, rate_of_return: 6,
    gi_conversion_years: 3, gi_conversion_bracket: 24, gi_legacy_mode: true, rmd_treatment: 'reinvested', end_age: 90, ssi_annual_amount: 0 });
  const res = runGuaranteedIncomeSimulation(createSimulationInput(c, null));
  let sawIrmaa = false;
  for (const y of res.baseline) {
    const irmaa = y.irmaaSurcharge ?? 0;
    if (irmaa > 0) sawIrmaa = true;
    r.ran();
    const expected = Math.round((y.taxableBOY ?? 0) * 1.06) + (y.rmdAmount ?? 0) - (y.federalTax ?? 0) - (y.stateTax ?? 0) - irmaa;
    if (Math.abs(y.taxableBalance - expected) > 2)
      r.record({ fixture: tag, scenario: 'baseline', check: 'rmd-irmaa-paid', year: y.year, expected, actual: y.taxableBalance });
  }
  r.ran();
  if (!sawIrmaa) r.record({ fixture: tag, scenario: 'baseline', check: 'irmaa-present', actual: 0 });
}

// (c) No taxable account: the conversions' lookback IRMAA due in the purchase
//     year comes out of the annuity — purchase AV = prior Roth − IRMAA
//     (compound roll-up preset: bonus goes to the income base, not the AV).
{
  const tag = `${F}/gi-irmaa/after-purchase`;
  const c = makeClient({ blueprint_type: 'compound-rollup-income' as never, filing_status: 'single', age: 62, end_age: 92, state: 'TX',
    qualified_account_value: 90_000_000, taxable_accounts: 0, gi_conversion_years: 5, gi_conversion_bracket: 24,
    income_start_age: 74, payout_type: 'individual', ssi_annual_amount: 3_000_000 });
  const f = runGuaranteedIncomeSimulation(createSimulationInput(c, null)).formula;
  const i = f.findIndex(y => y.giPhase === 'purchase');
  const p = f[i], prev = f[i - 1];
  r.ran();
  if (!((p.irmaaSurcharge ?? 0) > 0)) r.record({ fixture: tag, scenario: 'formula', check: 'irmaa-present', actual: 0 });
  r.ran();
  const expected = prev.rothBalance - (p.irmaaSurcharge ?? 0);
  if (Math.abs(p.traditionalBalance - expected) > 2)
    r.record({ fixture: tag, scenario: 'formula', check: 'purchase-year-irmaa-from-annuity', year: p.year, expected, actual: p.traditionalBalance });
}

// ---- 6. GI income phase: tax on outside income is paid from that income ----
// Both sides used to charge the FULL year's tax (pension + SS + GI) to the
// brokerage, driving it negative for clients with outside income, and netted
// it from the baseline's "after-tax GI". Now each side's brokerage pays only
// what its GI/IRA causes: strategy EOY = BOY × 1.06 + GI (Roth GI is tax-free,
// no IRA IRMAA once the lookback has passed); baseline never goes negative and
// its annual tax is the GI's marginal tax, unchanged by a pension's own tax.
{
  const tag = `${F}/gi-income-phase`;
  const y0 = new Date().getFullYear();
  const mk = (pension: number) => makeClient({ age: 62, blueprint_type: 'compound-rollup-income' as never, filing_status: 'single', state: 'TX', state_tax_rate: 0,
    qualified_account_value: 60_000_000, taxable_accounts: 0, tax_payment_source: 'from_ira', rate_of_return: 6,
    gi_conversion_years: 3, gi_conversion_bracket: 24, income_start_age: 70, end_age: 90, ssi_annual_amount: 3_000_000,
    non_ssi_income: pension ? Array.from({ length: 30 }, (_, i) => ({ year: y0 + i, age: String(62 + i), type: 'pension' as const, gross_taxable: pension, tax_exempt: 0 })) : [] });
  const res = runGuaranteedIncomeSimulation(createSimulationInput(mk(15_000_000), null));
  let sawIncome = false;
  for (const y of res.formula) {
    if (y.giPhase !== 'income' || y.age < 72) continue;
    sawIncome = true;
    r.ran();
    const expected = Math.round((y.taxableBOY ?? 0) * 1.06) + (y.rmdAmount ?? 0);
    if (Math.abs(y.taxableBalance - expected) > 2)
      r.record({ fixture: tag, scenario: 'formula', check: 'strategy-banks-gi-untaxed', year: y.year, expected, actual: y.taxableBalance });
  }
  r.ran();
  if (!sawIncome) r.record({ fixture: tag, scenario: 'formula', check: 'income-present', actual: 0 });
  for (const y of res.baseline) {
    r.ran();
    if (y.taxableBalance < 0) r.record({ fixture: tag, scenario: 'baseline', check: 'no-negative-taxable', year: y.year, actual: y.taxableBalance });
  }
}

r.print('Early-withdrawal penalty paid; blank state rate = form default');
process.exit(r.breaches.length > 0 ? 1 : 0);
