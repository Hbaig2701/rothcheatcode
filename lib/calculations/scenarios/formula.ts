import type { Client } from '@/lib/types/client';
import type { YearlyResult } from '../types';
import { calculateAge, getAgeAtYearOffset, getBirthYearFromAge, getBirthYear, ssStartYearFraction } from '../utils/age';
import { calculateRMD } from '../modules/rmd';
import {
  calculateFederalTax,
  determineTaxBracket
} from '../modules/federal-tax';
import { calculateStateTax } from '../modules/state-tax';
import { calculateIRMAAWithLookback } from '../modules/irmaa';
import { getEffectiveDeduction } from '@/lib/data/standard-deductions';
import { applyTaxCreditCarryforward } from '../utils/tax-credits';
import { getStateTaxRate } from '@/lib/data/states';
import { getNonSSIIncomeForYear, getTaxExemptIncomeForYear, getPreferentialIncomeForYear } from '../utils/income';
import {
  getMarginalBracket,
  computeTaxableIncomeWithSS,
  calculateSSAwareOptimalConversion,
  calculateSSAwareIRAWithdrawalPlan,
  calculateConversionTaxWithSS,
} from '../tax-helpers';
import { getAdvisoryFeeRate, advisoryFeeCharge } from '../utils/advisory-fee';
import { managedRothShare, managedRothGrowthRate } from '../utils/aum-destination';
import { brokerageInterest, nextTaxableCash } from '../utils/taxable-cash';
import { makeSurvivorResolver, householdSocialSecurity } from '../utils/widow';

/**
 * Run Formula scenario: strategic Roth conversions
 *
 * Per specification:
 * - Initial value = qualified_account_value × (1 + bonus_rate)
 * - Optimal conversion fills up to target bracket ceiling WITH Social Security
 *   taxation correctly accounted for (the "SS tax torpedo" — up to 85% of
 *   benefits become taxable once provisional income exceeds thresholds).
 * - Interest = (B.O.Y. Balance - Distribution) × Rate
 * - Conversion tax = (federal + state tax WITH conversion) − (federal + state
 *   tax WITHOUT conversion). Captures any extra tax from more SS becoming
 *   taxable once the conversion pushes provisional income higher.
 * - IRMAA uses 2-year lookback
 *
 * Supports both legacy DOB-based approach and new age-based approach
 */
export function runFormulaScenario(
  client: Client,
  startYear: number,
  projectionYears: number
): YearlyResult[] {
  const results: YearlyResult[] = [];

  // Determine if using new age-based approach or legacy DOB approach
  const useAgeBased = client.age !== undefined && client.age > 0;
  const clientAge = useAgeBased ? client.age : (client.date_of_birth ? calculateAge(client.date_of_birth, startYear) : 62);
  const birthYear = useAgeBased
    ? getBirthYearFromAge(clientAge, startYear)
    : (client.date_of_birth ? getBirthYear(client.date_of_birth) : startYear - clientAge);

  // Use rate_of_return for formula scenario (spec default: 7%)
  const growthRate = (client.rate_of_return ?? client.growth_rate ?? 7) / 100;

  // Initial qualified account value
  const initialQualifiedValue = client.qualified_account_value ?? client.traditional_ira ?? 0;

  // Apply insurance product bonus
  // Per specification: formula_initial_value = qualified_account_value × (1 + bonus_rate)
  const bonusRate = (client.bonus_percent ?? 10) / 100;
  let iraBalance = Math.round(initialQualifiedValue * (1 + bonusRate));

  let rothBalance = client.roth_ira ?? 0;
  let taxableBalance = client.taxable_accounts ?? 0;
  // Idle RMD cash inside taxableBalance ('cash' mode only) — see utils/taxable-cash.ts.
  let taxableCash = 0;

  // Advisory fee on managed balances (Traditional + Roth + taxable). The
  // advisor's own fee, charged on whatever accounts the money sits in — which
  // is what lets a client convert 100% to a Roth and still be billed on it
  // (aum_allocation_percent can't express that; at 100% nothing converts). The
  // matching baseline charge lives in baseline.ts and defaults to ON so the
  // comparison stays symmetric. 0 when off ⇒ byte-identical for existing
  // clients. See lib/calculations/utils/advisory-fee.ts.
  const advisoryFeeRate = getAdvisoryFeeRate(client, 'strategy');
  // MANAGED Roth sleeve — see lib/calculations/utils/aum-destination.ts. 0 for
  // every client whose aum_destination isn't 'roth', so this is byte-identical.
  const managedShare = managedRothShare(client);
  const managedGrowthRate = managedRothGrowthRate(client);
  let rothManagedBalance = 0;

  // Income history for IRMAA lookback
  const incomeHistory = new Map<number, number>();

  // SSI parameters (simplified: SSI treated as tax-exempt per spec)
  // Primary SSI
  const primarySsStartAge = client.ssi_payout_age ?? client.ss_start_age ?? 67;
  const primarySsAmount = client.ssi_annual_amount ?? client.ss_self ?? 0;

  // Spouse SSI (MFJ only)
  const spouseSsStartAge = client.spouse_ssi_payout_age ?? 67;
  const spouseSsAmount = client.spouse_ssi_annual_amount ?? client.ss_spouse ?? 0;

  // Spouse age tracking
  // Only carry spouse data when the filer is actually married. Stops a stale
  // spouse_age from leaking into the year-by-year table after an advisor
  // switches a client back to single/HoH.
  const isMarriedFiler = client.filing_status === 'married_filing_jointly'
    || client.filing_status === 'married_filing_separately';
  const useSpouseAgeBased = isMarriedFiler
    && client.spouse_age !== undefined
    && client.spouse_age !== null
    && client.spouse_age > 0;
  const initialSpouseAge = useSpouseAgeBased ? client.spouse_age! : null;

  const ssiColaRate = 0.02; // 2% annual COLA per spec

  // Target bracket for conversions (default 24%)
  const maxTaxRate = client.max_tax_rate ?? 24;

  // State tax rate (as decimal for conversion tax calculation)
  const stateTaxRateDecimal = client.state_tax_rate !== undefined && client.state_tax_rate !== null
    ? client.state_tax_rate / 100
    : getStateTaxRate(client.state);

  // Conversion timing
  const yearsToDefer = client.years_to_defer_conversion ?? 0;
  const conversionStartAge = clientAge + yearsToDefer;
  const conversionEndAge = client.end_age ?? 100; // Convert until end of projection

  // Tax payment source. 'from_ira' pays the conversion tax from the IRA (with
  // gross-up). We ALSO fall back to the IRA when the advisor chose 'from_taxable'
  // but the client has NO taxable account ($0): "pay from taxable" then has no
  // funding source, so the conversion tax was silently clamped to $0 (the
  // taxableBalance floor), making conversions look tax-free and the tax bracket
  // irrelevant to wealth (~160 clients — mostly the default from_taxable + $0
  // taxable). The report shows a banner. Clients WITH a taxable balance are
  // unchanged.
  const payTaxFromIRA = client.tax_payment_source === 'from_ira'
    || (client.taxable_accounts ?? 0) <= 0;

  // Conversion strategy controls (must mirror growth-formula.ts so the legacy
  // dispatch path doesn't silently ignore advisor-selected conversion types).
  const conversionType = client.conversion_type ?? 'optimized_amount';
  const fixedConversionAmount = client.fixed_conversion_amount ?? 0;
  const targetPartialAmount = client.target_partial_amount ?? 0;
  const respectPenaltyFreeLimit = client.respect_penalty_free_limit ?? false;
  const penaltyFreePercent = client.penalty_free_percent ?? 10;
  // 'tax_only' (legacy default) caps only tax-from-IRA. 'all_distributions'
  // caps total outflow (conv + RMD + tax-from-IRA). See growth-formula.ts.
  const penaltyFreeScope = client.penalty_free_scope ?? 'tax_only';
  const surrenderYears = client.surrender_years ?? 0;
  // RMD treatment matters for the taxable-account update logic — see the
  // big comment further down where taxableBalance is set each year.
  const rmdTreatment = client.rmd_treatment ?? 'reinvested';

  // Survivor filing per year (widow modeling — utils/widow.ts).
  const survivorFor = makeSurvivorResolver(client);

  // Cumulative converted across the projection — used by 'partial_amount' to
  // cap total conversions across years.
  let cumulativeConverted = 0;

  // Track conversion completion
  let conversionComplete = false;

  for (let yearOffset = 0; yearOffset < projectionYears; yearOffset++) {
    const year = startYear + yearOffset;
    const age = useAgeBased ? getAgeAtYearOffset(clientAge, yearOffset) : calculateAge(client.date_of_birth!, year);
    // Effective current spouse age — age-based primary (the app's main input,
    // matching baseline.ts + growth-formula.ts), dob fallback. Reading spouse_dob
    // only made age-based married clients lose the spouse's age-65 senior
    // deduction here, diverging from baseline for identical income.
    const spouseAge = initialSpouseAge !== null
      ? initialSpouseAge + yearOffset
      : (isMarriedFiler && client.spouse_dob ? calculateAge(client.spouse_dob, year) : null);

    // Beginning of Year balances
    const boyIRA = iraBalance;
    const boyRoth = rothBalance;
    const boyTaxable = taxableBalance;
    const boyTaxableCash = taxableCash;
    const boyCombined = boyIRA + boyRoth;

    // RMD (Required Minimum Distribution) — kicks in at the SECURE-Act
    // age (73 for current cohorts). Conversions in the same year reduce
    // the IRA but RMDs come off conceptually first. Previously this engine
    // hardcoded rmdAmount: 0, silently letting the IRA grow past 73 with
    // no forced distributions — wrong for any client who converts past
    // RMD age. Other engines (growth-formula.ts, baseline.ts) compute it;
    // this fallback now matches them.
    // SHORT-CIRCUIT: rmds_handled_externally → skip RMDs entirely on this
    // bucket (split-bucket strategies; matches baseline.ts and growth-formula.ts).
    const rmdAmount = client.rmds_handled_externally
      ? 0
      : calculateRMD({ age, traditionalBalance: boyIRA, birthYear }).rmdAmount;
    const iraAfterRmd = boyIRA - rmdAmount;

    // Primary SSI income (with COLA)
    // SS is entered in TODAY'S dollars. COLA years = min(yearOffset, age - startAge):
    // a client already collecting at the projection start grows only from the start
    // (yearOffset) — anchoring to (age - startAge) would re-apply COLA already baked
    // into their current benefit and over-state it. A future collector still grows
    // from the claim age (age - startAge = 0 at claim), matching the entered amount.
    const primarySsIncome = age >= primarySsStartAge
      ? Math.round(primarySsAmount * Math.pow(1 + ssiColaRate, Math.min(yearOffset, age - primarySsStartAge)) * ssStartYearFraction(client, 'client', age, primarySsStartAge, yearOffset))
      : 0;

    // Spouse SSI income (with COLA) - for MFJ
    let spouseSsIncome = 0;
    if (client.filing_status === 'married_filing_jointly' && spouseSsAmount > 0) {
      const currentSpouseAge = initialSpouseAge !== null ? initialSpouseAge + yearOffset : (spouseAge ?? 0);
      spouseSsIncome = currentSpouseAge >= spouseSsStartAge
        ? Math.round(spouseSsAmount * Math.pow(1 + ssiColaRate, Math.min(yearOffset, currentSpouseAge - spouseSsStartAge)) * ssStartYearFraction(client, 'spouse', currentSpouseAge, spouseSsStartAge, yearOffset))
        : 0;
    }

    // Widow modeling (utils/widow.ts): from the first-death year the survivor
    // files Single (brackets, deduction, IRMAA thresholds, no spouse age in the
    // deduction) and keeps only the larger Social Security check. Married-joint
    // every year when Widow Analysis is off. Mirrors baseline.ts.
    const { survivor, filingStatus } = survivorFor(year);
    // IRMAA is set from the return 2 years back, filed under THAT year's
    // status — the first two survivor years still use joint thresholds.
    const irmaaFilingStatus = survivorFor(year - 2).filingStatus;
    const taxSpouseAge = survivor ? undefined : (spouseAge ?? undefined);
    const ssIncome = householdSocialSecurity(primarySsIncome, spouseSsIncome, survivor);

    // Other taxable income (non-SSI) - year-specific from income table
    const otherIncome = getNonSSIIncomeForYear(client, year);
    // Preferential income + external MAGI — see growth-formula.ts for the notes.
    const preferentialIncome = getPreferentialIncomeForYear(client, year);
    const ltcgTax = Math.round(preferentialIncome * ((client.ltcg_rate ?? 15) / 100));
    const externalMagiIncome = client.external_magi_income_by_year?.[year] ?? 0;
    const taxExemptNonSSI = getTaxExemptIncomeForYear(client, year) + preferentialIncome;

    // Standard deduction (age-adjusted) + any advisor-entered additional deductions
    const deductions = getEffectiveDeduction(filingStatus, age, taxSpouseAge, year, client.additional_deductions);

    // Base ordinary income for ALL marginal-conversion-tax and bracket-fill
    // calculations: it MUST include the forced RMD, because the RMD is "first
    // dollars out" and fills the lower brackets before the conversion stacks on
    // top. Passing bare otherIncome here taxed the conversion as if it were the
    // only income (lower brackets), understating the conversion tax for every
    // from_ira + RMD client and overstating legacy. growth-formula.ts already
    // seeds its solver with the RMD-inclusive base (existingNonSSIncome); this
    // brings formula.ts to parity. (Audit finding, June 2026.)
    const otherIncomeForTax = otherIncome + rmdAmount;
    // Marginal conversion tax (fed+state) for converting `amount` on top of the
    // RMD-inclusive base — used by the self-consistent gross-up solvers below.
    const convTaxAt = (amount: number) => calculateConversionTaxWithSS({
      conversionAmount: amount,
      otherIncome: otherIncomeForTax,
      ssBenefits: ssIncome,
      taxExemptInterest: taxExemptNonSSI,
      deductions,
      filingStatus,
      taxYear: year,
      age,
      spouseAge: taxSpouseAge,
      state: client.state ?? 'CA',
      stateTaxRateDecimal,
    });

    // Tax picture WITHOUT any conversion this year — used as the baseline for
    // marginal-conversion-tax math AND for tax owed in years we don't convert.
    // RMDs ARE part of the no-conversion ordinary income (forced distribution).
    const taxInfoNoConv = computeTaxableIncomeWithSS({
      otherIncome: otherIncome + rmdAmount,
      ssBenefits: ssIncome,
      taxExemptInterest: taxExemptNonSSI,
      deductions,
      filingStatus,
      age,
      spouseAge: taxSpouseAge,
      taxYear: year,
    });
    const fedNoConv = calculateFederalTax({
      taxableIncome: taxInfoNoConv.taxableIncome,
      filingStatus,
      taxYear: year,
    }).totalTax;
    const stateNoConv = calculateStateTax({
      taxableIncome: taxInfoNoConv.taxableIncome,
      state: client.state,
      filingStatus,
      overrideRate: stateTaxRateDecimal,
    }).totalTax;

    // Determine conversion amount
    let conversionAmount = 0;
    let conversionTax = 0;
    let federalConversionTax = 0;
    let stateConversionTax = 0;

    // Carrier penalty-free cap during the surrender period (Allianz/American
    // Equity-style). Per advisor feedback (Joshua W., ticket 2b5ff7a4) the
    // cap restricts only the TAX dollars distributed out of the policy, not
    // the conversion itself (which is an intra-carrier Trad→Roth transfer).
    // The cap therefore only matters when tax is paid from the IRA. Anything
    // above the cap is funded externally (taxesPaidExternally on YearlyResult).
    // Mirrors the same logic in growth-formula.ts.
    const inSurrenderPeriod = yearOffset < surrenderYears;
    const taxCap = (respectPenaltyFreeLimit && inSurrenderPeriod && payTaxFromIRA)
      ? Math.round(boyIRA * penaltyFreePercent / 100)
      : Number.POSITIVE_INFINITY;
    // Outflow cap (strict 'all_distributions' scope): conv + RMD + tax all
    // count. RMD is mandatory so we subtract it from the cap first. The
    // remainder is the room for the conversion (and any tax from IRA).
    // Mirrors growth-formula.ts.
    const useOutflowCap =
      respectPenaltyFreeLimit &&
      inSurrenderPeriod &&
      penaltyFreeScope === 'all_distributions';
    const outflowCap = useOutflowCap
      ? Math.round(boyIRA * penaltyFreePercent / 100)
      : Number.POSITIVE_INFINITY;
    const conversionRoomUnderOutflowCap = useOutflowCap
      ? Math.max(0, outflowCap - rmdAmount)
      : Number.POSITIVE_INFINITY;
    const effectiveIraForConversion = Math.min(
      iraAfterRmd,
      conversionRoomUnderOutflowCap,
    );

    // Check if we should convert this year
    const shouldConvert = !conversionComplete &&
                          conversionType !== 'no_conversion' &&
                          age >= conversionStartAge &&
                          age <= conversionEndAge &&
                          effectiveIraForConversion > 100;

    // The IRA withdrawal taxable for the year. For external tax payment, only
    // the conversion is a taxable distribution. For internal tax payment, the
    // withheld tax is ALSO a taxable distribution (same 1099-R), so the full
    // conversion + tax-from-IRA is what the IRS sees.
    let totalIRAWithdrawal = 0;
    // True when the branch already produced authoritative tax numbers (planner
    // path or solved full/fixed) so we shouldn't recompute marginal tax below.
    let taxAlreadyComputed = false;

    // --- IRMAA surcharge + after-tax RMD (computed BEFORE conversion sizing so
    // the self-consistent gross-up below can use the after-tax RMD). IRMAA's
    // 2-year lookback reads only PRIOR years; the after-tax RMD depends only on
    // the RMD + existing income — neither depends on this year's conversion.
    let irmaaSurcharge = 0;
    let irmaaTierFromLookback = 0;
    if (age >= 65) {
      const irmaaResult = calculateIRMAAWithLookback(year, incomeHistory, irmaaFilingStatus);
      irmaaSurcharge = irmaaResult.annualSurcharge;
      irmaaTierFromLookback = irmaaResult.tier;
    }
    const grossOrdinaryIncome = rmdAmount + otherIncome;
    const rmdShareOfOrdinary = grossOrdinaryIncome > 0 ? rmdAmount / grossOrdinaryIncome : 0;
    const rmdAttributableTax = Math.round((fedNoConv + stateNoConv + irmaaSurcharge) * rmdShareOfOrdinary);
    const afterTaxForcedRmd = rmdAmount - rmdAttributableTax;

    // Self-consistent gross-up gate (mirrors growth-formula.ts): when the
    // conversion tax is paid fully from the IRA (no carrier penalty-free cap
    // routing overflow external, not the all-distributions outflow cap, and not
    // irmaa_threshold, excluded here until 2026-09-25 — see growth-formula.ts):
    // the conversion tax must be computed on the FULL conversion-attributable
    // distribution (conversion + the extra pull), because the extra pull is
    // itself taxable. The old full/fixed solvers taxed only the conversion →
    // over-converted and under-pulled the tax.
    const useSelfConsistent = payTaxFromIRA
      && taxCap === Number.POSITIVE_INFINITY
      && !useOutflowCap
      // irmaa_threshold stays on the legacy path for the DRAINING conversion
      // types only. full_conversion/fixed_amount size themselves to empty the
      // IRA (conv + tax = balance); the IRMAA cap then claws the conversion
      // back while the authoritative tax it set still assumes the full drain,
      // so the IRA is emptied to pay tax on a conversion that never happened
      // (Chris Cavanna: ending Roth $13.6M → $7.4M). The optimized/partial
      // planner has no such coupling — it re-plans against the IRMAA ceiling —
      // so those types DO use the self-consistent path (fixed 2026-09-25).
      && !(client.constraint_type === 'irmaa_threshold'
        && (conversionType === 'full_conversion' || conversionType === 'fixed_amount'));
    // full_conversion / fixed_amount use the self-consistent solvers under the
    // penalty-free caps too (tax_only AND the strict all_distributions outflow
    // cap) — mirror of growth-formula.ts useSelfConsistentDrain. The legacy
    // solver taxed the conversion alone, so the tax on the pull funding the tax
    // was booked but never debited (Dana Gibson / Chau Tran; strict cap found
    // testing Revol One BonusRev, Nov 2026). A tax_only cap is enforced on the
    // self-consistent tax further down by shrinking the whole distribution.
    // No irmaa_threshold exclusion here: this engine has no IRMAA conversion
    // ceiling (the constraint is growth-engine only), so the Chris Cavanna
    // claw-back coupling can't occur and excluding it only left the tax on the
    // tax unpaid.
    const useSelfConsistentDrain = payTaxFromIRA;
    // Set when a full/fixed self-consistent branch ran, so the display
    // attribution can recompute the conversion-ONLY tax (the branch leaves
    // federalConversionTax = tax on the FULL distribution, which is the correct
    // withholding but overstates the "Tax on Conversions" display columns).
    let selfConsistentTaxFromIra = false;

    if (shouldConvert) {
      // Branch on conversion strategy. Defaults match growth-formula.ts so
      // both engines respect the same advisor controls.
      if (conversionType === 'full_conversion') {
        if (payTaxFromIRA) {
          // Two regimes (mirrors growth-formula.ts):
          //   A — cap not binding (or ∞): conv + tax(conv) = effectiveIra.
          //   B — cap binding: conv = effectiveIra − taxCap, tax overflow external.
          // Detection: try Regime B; if the resulting tax indeed exceeds taxCap,
          // Regime B is correct. Otherwise fall through to Regime A.
          let useRegimeB = false;
          // Regime B (tax overflow → external) only applies in 'tax_only'
          // scope. In 'all_distributions' scope, effectiveIraForConversion
          // has already been bounded by the outflow cap, so Regime A's
          // conv + tax = effectiveIra solver naturally keeps total outflow
          // within the carrier allowance.
          if (taxCap !== Number.POSITIVE_INFINITY && !useOutflowCap && !useSelfConsistentDrain) {
            const tryConv = Math.max(0, effectiveIraForConversion - taxCap);
            const tryTax = calculateConversionTaxWithSS({
              conversionAmount: tryConv,
              otherIncome: otherIncomeForTax,
              ssBenefits: ssIncome,
              taxExemptInterest: taxExemptNonSSI,
              deductions,
              filingStatus,
              taxYear: year,
              age,
              spouseAge: taxSpouseAge,
              state: client.state ?? 'CA',
              stateTaxRateDecimal,
            });
            if (tryTax.federalTax + tryTax.stateTax > taxCap) {
              conversionAmount = tryConv;
              federalConversionTax = tryTax.federalTax;
              stateConversionTax = tryTax.stateTax;
              totalIRAWithdrawal = conversionAmount + Math.min(taxCap, federalConversionTax + stateConversionTax);
              useRegimeB = true;
            }
          }
          if (!useRegimeB && useSelfConsistentDrain) {
            // Regime A (self-consistent): empty the IRA. The whole distribution
            // (conversion + the extra pull funding the tax) is taxable, so the
            // conversion tax is on the full distribution; funded from the
            // after-tax RMD first, only the shortfall pulled extra.
            const tf = convTaxAt(effectiveIraForConversion);
            federalConversionTax = tf.federalTax;
            stateConversionTax = tf.stateTax;
            const extraNeeded = Math.max(0, tf.federalTax + tf.stateTax - Math.max(0, afterTaxForcedRmd));
            conversionAmount = Math.max(0, effectiveIraForConversion - extraNeeded);
            totalIRAWithdrawal = conversionAmount + federalConversionTax + stateConversionTax;
            selfConsistentTaxFromIra = true;
          } else if (!useRegimeB) {
            // Legacy iterative solver — carrier penalty-free / outflow cap cases.
            let solved = effectiveIraForConversion * (1 - (maxTaxRate / 100 + stateTaxRateDecimal));
            for (let i = 0; i < 5; i++) {
              const t = convTaxAt(solved);
              solved = effectiveIraForConversion - t.federalTax - t.stateTax;
            }
            conversionAmount = Math.max(0, Math.round(solved));
            const fcVerify = convTaxAt(conversionAmount);
            federalConversionTax = fcVerify.federalTax;
            stateConversionTax = fcVerify.stateTax;
            totalIRAWithdrawal = conversionAmount + federalConversionTax + stateConversionTax;
          }
          taxAlreadyComputed = true;
        } else {
          conversionAmount = effectiveIraForConversion;
          totalIRAWithdrawal = conversionAmount;
        }
      } else if (conversionType === 'fixed_amount' && fixedConversionAmount > 0) {
        if (payTaxFromIRA && useSelfConsistentDrain) {
          // Self-consistent gross-up coupled with RMD funding. Convert fixed X;
          // tax = convTaxAt(X + extraPull); extraPull = max(0, tax − afterTaxRMD).
          // Coupled, so iterate. If X + extraPull won't fit, empty the IRA.
          const R = Math.max(0, afterTaxForcedRmd);
          let convX = Math.min(fixedConversionAmount, effectiveIraForConversion);
          let extraPull = 0, tF = 0, tS = 0;
          for (let i = 0; i < 12; i++) {
            const t = convTaxAt(convX + extraPull);
            tF = t.federalTax; tS = t.stateTax;
            const newExtra = Math.max(0, tF + tS - R);
            if (convX + newExtra > effectiveIraForConversion) {
              const tf = convTaxAt(effectiveIraForConversion);
              tF = tf.federalTax; tS = tf.stateTax;
              extraPull = Math.max(0, tF + tS - R);
              convX = Math.max(0, effectiveIraForConversion - extraPull);
              break;
            }
            if (Math.abs(newExtra - extraPull) <= 1) { extraPull = newExtra; break; }
            extraPull = newExtra;
          }
          conversionAmount = convX;
          federalConversionTax = tF;
          stateConversionTax = tS;
          totalIRAWithdrawal = conversionAmount + federalConversionTax + stateConversionTax;
          taxAlreadyComputed = true;
          selfConsistentTaxFromIra = true;
        } else if (payTaxFromIRA) {
          const estEffRate = maxTaxRate / 100 + stateTaxRateDecimal;
          const maxConvWithTax = Math.floor(effectiveIraForConversion / (1 + estEffRate));
          if (maxConvWithTax < fixedConversionAmount) {
            // Not enough room — solve like full_conversion against effectiveIra
            let solved = effectiveIraForConversion * (1 - estEffRate);
            for (let i = 0; i < 5; i++) {
              const t = convTaxAt(solved);
              solved = effectiveIraForConversion - t.federalTax - t.stateTax;
            }
            conversionAmount = Math.max(0, Math.round(solved));
          } else {
            conversionAmount = fixedConversionAmount;
          }
          const fxVerify = convTaxAt(conversionAmount);
          federalConversionTax = fxVerify.federalTax;
          stateConversionTax = fxVerify.stateTax;
          totalIRAWithdrawal = conversionAmount + federalConversionTax + stateConversionTax;
          taxAlreadyComputed = true;
        } else {
          conversionAmount = Math.min(fixedConversionAmount, effectiveIraForConversion);
          totalIRAWithdrawal = conversionAmount;
        }
      } else if (conversionType === 'optimized_amount' || conversionType === 'partial_amount') {
        // partial_amount: same as optimized, but cap by remaining cumulative cap.
        const partialRemaining = conversionType === 'partial_amount'
          ? Math.max(0, targetPartialAmount - cumulativeConverted)
          : Number.POSITIVE_INFINITY;
        // UNITS: partialRemaining is a NET target (Roth dollars still owed, which
        // is what cumulativeConverted tracks), but this value is handed to the
        // planner as a GROSS withdrawal budget — when tax is paid from the IRA the
        // planner splits it into conversion + tax_from_IRA. Passing the net target
        // straight through spent it on tax as well as conversion, converting only
        // ~(1 − effective rate) of the intended amount each year and stretching the
        // target over many extra years. Mirror of the growth-formula.ts fix.
        // (Jorge Tola / Mela Desai, Aug 2026.)
        const partialGrossUpDivisor = payTaxFromIRA
          ? Math.max(0.1, 1 - (maxTaxRate / 100 + stateTaxRateDecimal))
          : 1;
        const partialBudget = Number.isFinite(partialRemaining)
          ? partialRemaining / partialGrossUpDivisor
          : Number.POSITIVE_INFINITY;
        const cappedIra = Math.min(effectiveIraForConversion, partialBudget);

        if (cappedIra <= 0) {
          // Cap exhausted — no conversion this year.
          conversionAmount = 0;
        } else if (payTaxFromIRA && useSelfConsistent) {
          // F6 fix: RMD-funded bracket fill. The conversion fills the target
          // bracket; the conversion tax is funded from the after-tax RMD first
          // (v64), so only the tax BEYOND the RMD pulls EXTRA taxable dollars and
          // shrinks the fillable room. The full_conversion / fixed_amount
          // self-consistent branches already do this (afterTaxForcedRmd); the
          // optimized/partial branch previously sized conversion + the FULL tax
          // to the bracket via calculateSSAwareIRAWithdrawalPlan, double-counting
          // the RMD (once in otherIncomeForTax, once as reserved tax room) and
          // under-converting once RMDs begin (audit F6, ~$0.5M of conversions
          // never made for a typical from-IRA client). The taxable distribution
          // that fills the bracket is conversion + extraPull = bracketRoom, with
          // extraPull = max(0, tax(bracketRoom) − afterTaxForcedRmd). Downstream
          // (conversionTaxFundedFromRmd / extraPullForTax) splits the tax exactly
          // the same way, so this only corrects the SIZE of the conversion.
          const R = Math.max(0, afterTaxForcedRmd);
          const bracketRoom = calculateSSAwareOptimalConversion({
            iraBalance: cappedIra,
            otherIncome: otherIncomeForTax,
            ssBenefits: ssIncome,
            taxExemptInterest: taxExemptNonSSI,
            deductions,
            maxBracketRate: maxTaxRate,
            filingStatus,
            taxYear: year,
            age,
            spouseAge: taxSpouseAge,
          });
          const tFull = convTaxAt(bracketRoom);
          const extraPull = Math.max(0, tFull.federalTax + tFull.stateTax - R);
          conversionAmount = Math.max(0, Math.min(bracketRoom - extraPull, cappedIra));
          federalConversionTax = tFull.federalTax;
          stateConversionTax = tFull.stateTax;
          totalIRAWithdrawal = conversionAmount + federalConversionTax + stateConversionTax;
          taxAlreadyComputed = true;
          selfConsistentTaxFromIra = true;
        } else if (payTaxFromIRA) {
          const plan = calculateSSAwareIRAWithdrawalPlan({
            iraBalance: cappedIra,
            otherIncome: otherIncomeForTax,
            ssBenefits: ssIncome,
            taxExemptInterest: taxExemptNonSSI,
            deductions,
            maxBracketRate: maxTaxRate,
            filingStatus,
            taxYear: year,
            age,
            spouseAge: taxSpouseAge,
            state: client.state,
            stateTaxRateDecimal,
          });
          conversionAmount = plan.conversion;
          totalIRAWithdrawal = plan.totalIRAWithdrawal;
          federalConversionTax = plan.federalTaxFromIRA;
          stateConversionTax = plan.stateTaxFromIRA;
          taxAlreadyComputed = true;

          // Penalty-free TAX cap (tax_only scope, tax paid from the IRA): the
          // tax pulled from the IRA must fit the penalty-free allowance. Rather
          // than keep the bracket-filling conversion and route the tax overflow
          // to EXTERNAL funds a from-IRA client doesn't have, size the conversion
          // DOWN until its IRA tax fits the cap — everything stays in the IRA.
          // Mirror of the growth-formula.ts fix (Joshua Williamson / Jim Nelson).
          if (taxCap !== Number.POSITIVE_INFINITY && !useOutflowCap
              && federalConversionTax + stateConversionTax > taxCap) {
            let lo = 0;
            let hi = conversionAmount + federalConversionTax + stateConversionTax;
            let bestConv = 0, bestFed = 0, bestState = 0, bestTotal = 0;
            for (let i = 0; i < 40; i++) {
              const mid = (lo + hi) / 2;
              const p = calculateSSAwareIRAWithdrawalPlan({
                iraBalance: mid,
                otherIncome: otherIncomeForTax,
                ssBenefits: ssIncome,
                taxExemptInterest: taxExemptNonSSI,
                deductions,
                maxBracketRate: maxTaxRate,
                filingStatus,
                taxYear: year,
                age,
                spouseAge: taxSpouseAge,
                state: client.state,
                stateTaxRateDecimal,
              });
              if (p.federalTaxFromIRA + p.stateTaxFromIRA <= taxCap) {
                bestConv = p.conversion;
                bestFed = p.federalTaxFromIRA;
                bestState = p.stateTaxFromIRA;
                bestTotal = p.totalIRAWithdrawal;
                lo = mid;
              } else {
                hi = mid;
              }
            }
            conversionAmount = bestConv;
            totalIRAWithdrawal = bestTotal;
            federalConversionTax = bestFed;
            stateConversionTax = bestState;
          }
        } else {
          conversionAmount = calculateSSAwareOptimalConversion({
            iraBalance: cappedIra,
            otherIncome: otherIncomeForTax,
            ssBenefits: ssIncome,
            taxExemptInterest: taxExemptNonSSI,
            deductions,
            maxBracketRate: maxTaxRate,
            filingStatus,
            taxYear: year,
            age,
            spouseAge: taxSpouseAge,
          });
          totalIRAWithdrawal = conversionAmount;
        }

        // Belt-and-braces: target_partial_amount is a hard ceiling on Roth
        // dollars. The gross-up above should land at or under it, but clamp
        // regardless of which branch ran, scaling the tax to stay consistent.
        if (conversionType === 'partial_amount' && conversionAmount > partialRemaining) {
          conversionAmount = partialRemaining;
          if (payTaxFromIRA) {
            // Re-solve the tax on the trimmed conversion (mirror of growth-
            // formula.ts). Scaling by the trim ratio kept the AVERAGE rate on
            // dollars trimmed off the top bracket, over-pulling tax that then
            // left the IRA unbooked. The pull that funds the tax is taxable; the
            // self-consistent path credits the after-tax RMD.
            const R = useSelfConsistent ? Math.max(0, afterTaxForcedRmd) : 0;
            let extraPull = 0, tF = 0, tS = 0;
            for (let i = 0; i < 12; i++) {
              const t = convTaxAt(conversionAmount + extraPull);
              tF = t.federalTax; tS = t.stateTax;
              const newExtra = Math.max(0, tF + tS - R);
              if (Math.abs(newExtra - extraPull) <= 1) { extraPull = newExtra; break; }
              extraPull = newExtra;
            }
            federalConversionTax = tF;
            stateConversionTax = tS;
            totalIRAWithdrawal = conversionAmount + tF + tS;
            taxAlreadyComputed = true;
          } else {
            totalIRAWithdrawal = conversionAmount;
          }
        }
      }

      // Penalty-free TAX cap for fixed_amount / full_conversion (the optimized/
      // partial planner path is handled in its branch above). When the cap binds
      // and tax is paid from the IRA, size the conversion DOWN so its IRA tax
      // fits the allowance — instead of keeping the user-pinned / full conversion
      // and routing the tax overflow to external funds a from_ira client doesn't
      // have. Recomputes tax + totalIRAWithdrawal inline since these branches set
      // taxAlreadyComputed. Mirrors growth-formula.ts (Joshua Williamson follow-up).
      if (selfConsistentTaxFromIra && conversionAmount > 0 && taxCap !== Number.POSITIVE_INFINITY && !useOutflowCap
          && (conversionType === 'fixed_amount' || conversionType === 'full_conversion')
          && federalConversionTax + stateConversionTax > taxCap) {
        // Self-consistent version (mirror of growth-formula.ts): the tax was
        // priced on the whole distribution D = conversion + extra pull, so meet
        // the cap on THAT tax — largest D whose tax fits — then split D back
        // into conversion + pull (tax funded from the after-tax RMD first).
        const R = Math.max(0, afterTaxForcedRmd);
        const currentD = conversionAmount + Math.max(0, federalConversionTax + stateConversionTax - R);
        let lo = 0, hi = currentD;
        for (let i = 0; i < 40; i++) {
          const mid = (lo + hi) / 2;
          const t = convTaxAt(mid);
          if (t.federalTax + t.stateTax <= taxCap) lo = mid; else hi = mid;
        }
        const capD = Math.floor(lo);
        const capTax = convTaxAt(capD);
        federalConversionTax = capTax.federalTax;
        stateConversionTax = capTax.stateTax;
        conversionAmount = Math.max(0, capD - Math.max(0, federalConversionTax + stateConversionTax - R));
        totalIRAWithdrawal = conversionAmount + federalConversionTax + stateConversionTax;
        taxAlreadyComputed = true;
      } else if (payTaxFromIRA && conversionAmount > 0 && taxCap !== Number.POSITIVE_INFINITY && !useOutflowCap
          && !selfConsistentTaxFromIra
          && (conversionType === 'fixed_amount' || conversionType === 'full_conversion')) {
        const capTax0 = calculateConversionTaxWithSS({
          conversionAmount, otherIncome: otherIncomeForTax, ssBenefits: ssIncome,
          taxExemptInterest: taxExemptNonSSI, deductions,
          filingStatus, taxYear: year,
          age, spouseAge: taxSpouseAge,
          state: client.state ?? 'CA', stateTaxRateDecimal,
        });
        if (capTax0.federalTax + capTax0.stateTax > taxCap) {
          let lo = 0, hi = conversionAmount;
          for (let i = 0; i < 40; i++) {
            const mid = (lo + hi) / 2;
            const t = calculateConversionTaxWithSS({
              conversionAmount: mid, otherIncome: otherIncomeForTax, ssBenefits: ssIncome,
              taxExemptInterest: taxExemptNonSSI, deductions,
              filingStatus, taxYear: year,
              age, spouseAge: taxSpouseAge,
              state: client.state ?? 'CA', stateTaxRateDecimal,
            });
            if (t.federalTax + t.stateTax <= taxCap) lo = mid; else hi = mid;
          }
          conversionAmount = Math.floor(lo);
          const finalTax = calculateConversionTaxWithSS({
            conversionAmount, otherIncome: otherIncomeForTax, ssBenefits: ssIncome,
            taxExemptInterest: taxExemptNonSSI, deductions,
            filingStatus, taxYear: year,
            age, spouseAge: taxSpouseAge,
            state: client.state ?? 'CA', stateTaxRateDecimal,
          });
          federalConversionTax = finalTax.federalTax;
          stateConversionTax = finalTax.stateTax;
          totalIRAWithdrawal = conversionAmount + finalTax.federalTax + finalTax.stateTax;
          taxAlreadyComputed = true;
        }
      }

      // For paths that haven't already produced authoritative tax numbers
      // (external-tax full/fixed/optimized/partial), compute the SS-aware
      // marginal conversion tax against the chosen conversion amount.
      if (conversionAmount > 0 && !taxAlreadyComputed) {
        const taxInfoWithConv = computeTaxableIncomeWithSS({
          otherIncome: otherIncomeForTax + conversionAmount,
          ssBenefits: ssIncome,
          taxExemptInterest: taxExemptNonSSI,
          deductions,
          filingStatus,
          age,
          spouseAge: taxSpouseAge,
          taxYear: year,
        });
        const fedWithConv = calculateFederalTax({
          taxableIncome: taxInfoWithConv.taxableIncome,
          filingStatus,
          taxYear: year,
        }).totalTax;
        const stateWithConv = calculateStateTax({
          taxableIncome: taxInfoWithConv.taxableIncome,
          state: client.state,
          filingStatus,
          overrideRate: stateTaxRateDecimal,
        }).totalTax;
        federalConversionTax = Math.max(0, fedWithConv - fedNoConv);
        stateConversionTax = Math.max(0, stateWithConv - stateNoConv);
      }
      conversionTax = federalConversionTax + stateConversionTax;

      // Track cumulative converted for the partial cap.
      cumulativeConverted += conversionAmount;

      // Conversion is complete when nothing's left after the RMD AND this
      // year's conversion. Previously this checked boyIRA only, which
      // worked when rmdAmount was hardcoded to 0 but now needs to subtract
      // the RMD too or post-73 clients would loop forever.
      if (iraAfterRmd - conversionAmount <= 0) {
        conversionComplete = true;
      }
    }

    // Execute conversion. When payTaxFromIRA, the IRA funds the conversion
    // and the conversion tax — but the conversion tax is capped by the
    // carrier penalty-free allowance (taxCap) when active. Anything above the
    // cap is funded externally (taxesPaidExternally on YearlyResult). Mirror
    // of the same split in growth-formula.ts.
    const conversionTaxBeforeSplit = payTaxFromIRA ? (federalConversionTax + stateConversionTax) : 0;
    // In 'all_distributions' scope the conversion was already sized so
    // conv + tax fits under the outflow cap; nothing overflows externally.
    const conversionTaxFromIRA = payTaxFromIRA
      ? (useOutflowCap
          ? conversionTaxBeforeSplit
          : Math.min(taxCap, conversionTaxBeforeSplit))
      : 0;
    const conversionTaxExternal = payTaxFromIRA
      ? Math.max(0, conversionTaxBeforeSplit - conversionTaxFromIRA)
      : 0;
    // RMD-funds-tax: the IRA-funded conversion tax is withheld from the RMD's
    // after-tax cash first; only the shortfall is pulled as an EXTRA distribution
    // beyond the RMD. The RMD already left the IRA (iraAfterRmd), so the portion
    // funded by it must NOT re-deplete the IRA or be re-recognized as income.
    // conversionTaxFromIRA (gross) is retained for the "taxes paid from IRA"
    // display — the full tax IS paid with IRA dollars, just out of the RMD.
    const conversionTaxFundedFromRmd = Math.min(conversionTaxFromIRA, Math.max(0, afterTaxForcedRmd));
    const extraPullForTax = conversionTaxFromIRA - conversionTaxFundedFromRmd;
    // RMD has already been mentally pulled off the IRA above (iraAfterRmd).
    // Now the conversion + the EXTRA tax pull (capped) come off too. Floor at 0:
    // a traditional IRA can never go negative. In a depletion year the iterative
    // tax solvers (full/fixed, and the penalty-free cap-down) can size
    // conversion + tax a few cents above the remaining balance — without this
    // floor that residual compounds via interest into a small negative balance
    // in later years. Mirrors the same floor in growth-formula.ts (Kwanza E.).
    const iraAfterConversionBeforePenalty = Math.max(0, iraAfterRmd - conversionAmount - extraPullForTax);
    // 10% early-withdrawal penalty on the EXTRA pull to cover tax when under
    // 59.5 (RMDs are age 73+, so extraPullForTax == conversionTaxFromIRA
    // whenever age < 60 anyway). The penalty is real money that leaves the
    // client: it is paid from the IRA alongside the tax (the client is paying
    // the tax from the IRA, so it has no outside cash), and any part the IRA
    // can't cover comes from the taxable account, then the Roth (below).
    // Previously it was added to totalTax but debited from no balance, so
    // wealth/legacy ignored it. (Second-order tax on the penalty dollars
    // themselves is not modeled — ~1/3 of 10% of the tax pull.)
    const earlyWithdrawalPenalty =
      extraPullForTax > 0 && age < 60
        ? Math.round(extraPullForTax * 0.10)
        : 0;
    const penaltyFromIra = Math.min(earlyWithdrawalPenalty, iraAfterConversionBeforePenalty);
    const penaltyUnfundedByIra = earlyWithdrawalPenalty - penaltyFromIra;
    const iraAfterConversion = iraAfterConversionBeforePenalty - penaltyFromIra;
    // Override the per-branch totalIRAWithdrawal so the IRS-visible 1099-R
    // amount matches what was actually distributed (conv + EXTRA tax pull; the
    // RMD-funded tax is already inside rmdAmount). The recomputed federal/state
    // tax below uses this value, so without this override an advisor would see
    // ordinary-income tax computed against an IRA distribution larger than what
    // physically left the policy.
    totalIRAWithdrawal = conversionAmount + extraPullForTax;
    const rothAfterConversion = boyRoth + conversionAmount;

    // Interest = (B.O.Y. Balance − Distribution) × Rate
    const iraInterest = Math.round(iraAfterConversion * growthRate);
    // Roth interest splits across the managed sleeve (its own rate) and the
    // rest. managedShare is 0 unless aum_destination is 'roth', in which case
    // this collapses to the previous single-rate expression exactly.
    const boyRothManaged = rothManagedBalance;
    const managedAfterConversion = boyRothManaged + Math.round(conversionAmount * managedShare);
    const managedInterest = Math.round(managedAfterConversion * managedGrowthRate);
    const rothInterest = Math.round((rothAfterConversion - managedAfterConversion) * growthRate)
      + managedInterest;
    rothManagedBalance = managedAfterConversion + managedInterest;

    // Final tax picture. The IRS sees the full IRA distribution (RMD +
    // conversion + any tax withheld from the IRA), so we pass them all
    // when computing the year's taxable income.
    const taxInfoFinal = (totalIRAWithdrawal + rmdAmount) > 0
      ? computeTaxableIncomeWithSS({
          otherIncome: otherIncome + rmdAmount + totalIRAWithdrawal,
          ssBenefits: ssIncome,
          taxExemptInterest: taxExemptNonSSI,
          deductions,
          filingStatus,
          age,
          spouseAge: taxSpouseAge,
          taxYear: year,
        })
      : taxInfoNoConv;
    const federalResult = calculateFederalTax({
      taxableIncome: taxInfoFinal.taxableIncome,
      filingStatus,
      taxYear: year,
    });
    const stateResult = calculateStateTax({
      taxableIncome: taxInfoFinal.taxableIncome,
      state: client.state,
      filingStatus,
      overrideRate: stateTaxRateDecimal,
    });

    // MAGI for IRMAA = AGI + tax-exempt interest (SSA POMS HI 01101.010).
    // taxInfoFinal.agi already = (otherIncome + rmdAmount + totalIRAWithdrawal)
    // + the TAXABLE portion of SS, so it captures every IRA distribution while
    // counting only the taxable share of Social Security. Adding gross SS back
    // (the prior behavior) overstated MAGI by the non-taxable SS portion and
    // inflated IRMAA tiers/surcharges. (Mark Nichols sample-client audit, 2026-07.)
    const grossIncomeWithWithdrawal = otherIncome + rmdAmount + totalIRAWithdrawal;
    const magi = taxInfoFinal.agi + taxExemptNonSSI;
    // Store MAGI for FUTURE years' IRMAA lookback. irmaaSurcharge / tier for THIS
    // year were already computed above (before the conversion-tax split) so the
    // RMD-funds-tax math could use the surcharge — IRMAA's 2-year lookback never
    // reads the current year, so computing it earlier is equivalent.
    incomeHistory.set(year, magi + externalMagiIncome);

    // earlyWithdrawalPenalty was computed (and debited) at the IRA step above.

    // Total tax this year = full federal + full state + IRMAA + penalty.
    // (Previously this was conversionTax only, which silently zeroed out tax
    // on any non-conversion ordinary income or taxable SS.)
    const totalTax = federalResult.totalTax + ltcgTax + stateResult.totalTax + irmaaSurcharge + earlyWithdrawalPenalty;

    // End of Year balances
    iraBalance = iraAfterConversion + iraInterest;
    rothBalance = rothAfterConversion + rothInterest;

    // ---- Symmetric tax accounting between baseline and strategy (option B) ----
    // Only tax genuinely funded FROM the taxable brokerage reduces it:
    //   • conversion tax paid from external/taxable funds (when !payTaxFromIRA);
    //     conversion tax paid from the IRA never touches the brokerage.
    //   • the forced RMD's OWN attributable tax — netted out of the RMD before
    //     it lands in the account (afterTaxForcedRmd below).
    // Tax on every OTHER income line (SS, wages, non-SSI) is funded by that
    // income itself, NOT the brokerage — an income source always covers the
    // tax on its own dollars. This matches the baseline engine's option-B fix
    // (baseline.ts) so reinvested RMDs accumulate identically on both sides;
    // previously this branch deducted the FULL totalTax, which understated the
    // strategy's taxable account vs the baseline for partial-conversion clients
    // in reinvested mode (ticket 2a95f2e9 follow-up).
    const conversionFedStateTax = federalConversionTax + stateConversionTax;
    const externalConversionTax = payTaxFromIRA ? 0 : conversionFedStateTax;
    // Forced-RMD attributable tax — identical method AND basis to baseline.ts
    // so a zero/partial-conversion strategy accumulates reinvested RMDs exactly
    // like the baseline. Baseline pro-rates its full no-conversion totalTax
    // (fed + state + IRMAA) by the RMD's share of (RMD + other income). We
    // mirror that: fedNoConv/stateNoConv are the no-conversion fed/state tax,
    // and irmaaSurcharge equals the no-conversion IRMAA when no conversion is
    // happening (and is the realistic with-conversion IRMAA otherwise). The
    // early-withdrawal penalty is always $0 in RMD years (age ≥ 73 ≫ 59½), so
    // it's correctly omitted. Including IRMAA here is what makes the strategy's
    // reinvested-RMD accumulation match baseline to the dollar in the no-
    // conversion case (verified via the symmetry harness).
    // grossOrdinaryIncome / rmdShareOfOrdinary / rmdAttributableTax /
    // afterTaxForcedRmd are computed ABOVE — before the conversion-tax split —
    // because the RMD-funds-tax logic needs the after-tax RMD figure. Same
    // method/basis as baseline.ts; reused here for the reinvested-RMD inflow.
    // The brokerage earns interest in every mode; only idle RMD cash ('cash'
    // mode) doesn't, and 'spent' just means the RMD never lands here (v88 — see
    // baseline.ts). Clamp at $0 (Jorge V., ticket 809a5774) remains only as a
    // defensive floor and should virtually never bind now.
    const taxableInterest = brokerageInterest(boyTaxable, boyTaxableCash, growthRate);
    // RMD-funds-tax (reinvested mode): conversion tax withheld from the RMD goes
    // to the IRS, not the brokerage — subtract it so the cash isn't double-counted.
    const reinvestedRmdToTaxable = Math.max(0, afterTaxForcedRmd - conversionTaxFundedFromRmd);
    const desiredTaxableBalance = rmdTreatment === 'spent'
      ? boyTaxable + taxableInterest - externalConversionTax
      : boyTaxable + reinvestedRmdToTaxable + taxableInterest - externalConversionTax;
    taxableBalance = Math.max(0, desiredTaxableBalance);
    // Early-withdrawal penalty the drained IRA couldn't cover: taxable, then Roth.
    if (penaltyUnfundedByIra > 0) {
      const fromTaxable = Math.min(penaltyUnfundedByIra, taxableBalance);
      taxableBalance -= fromTaxable;
      rothBalance = Math.max(0, rothBalance - (penaltyUnfundedByIra - fromTaxable));
      rothManagedBalance = Math.min(rothManagedBalance, rothBalance);
    }

    // Advisory fee on managed balances, charged pro-rata from each bucket at
    // end of year (after growth, after the conversion-tax flows settle). No tax
    // effect: advisory fees aren't deductible post-TCJA and a fee paid from an
    // IRA out of its own assets isn't a taxable distribution, so none of the
    // tax math above re-computes. Next year's RMD base shrinks automatically,
    // which is correct — RMDs are figured on the prior year-end balance.
    let yearAdvisoryFee = 0;
    if (advisoryFeeRate > 0) {
      const fee = advisoryFeeCharge(advisoryFeeRate, {
        traditional: iraBalance,
        roth: rothBalance,
        taxable: taxableBalance,
      });
      iraBalance -= fee.traditional;
      if (fee.roth > 0 && rothBalance > 0) {
        // Keep the managed sleeve a subset of the post-fee Roth balance.
        rothManagedBalance = Math.round(rothManagedBalance * (rothBalance - fee.roth) / rothBalance);
      }
      rothBalance -= fee.roth;
      taxableBalance -= fee.taxable;
      yearAdvisoryFee = fee.total;
    }
    taxableCash = nextTaxableCash(rmdTreatment, boyTaxableCash, reinvestedRmdToTaxable, taxableBalance);

    // Split federal/state tax between "on conversion" and "on ordinary/SS income"
    // for display breakdowns. Ordinary portion is what remains after subtracting
    // the marginal conversion tax.
    // For the self-consistent full/fixed from-IRA path, federalConversionTax holds
    // the tax on the FULL distribution (conversion + gross-up pull) — correct for
    // the withholding, but the display "Tax on Conversions" columns should reflect
    // the converted slice only (the gross-up pull is an ordinary IRA distribution
    // whose tax belongs in the ordinary split). Recompute conversion-only here so
    // these columns aren't overstated and the ordinary split isn't squeezed to ~$0.
    const convOnlyTax = selfConsistentTaxFromIra && conversionAmount > 0
      ? convTaxAt(conversionAmount)
      : { federalTax: federalConversionTax, stateTax: stateConversionTax };
    const dispFederalConvTax = convOnlyTax.federalTax;
    const dispStateConvTax = convOnlyTax.stateTax;
    const federalTaxOnOrdinaryAndSS = Math.max(0, federalResult.totalTax - dispFederalConvTax);
    const stateTaxOnOrdinaryAndSS = Math.max(0, stateResult.totalTax - dispStateConvTax);

    // Split the residual (non-conversion) tax between ordinary income and the
    // taxable-SS portion. The ordinary base MUST include the forced RMD — it is
    // ordinary income the residual tax is levied on. Omitting it (denominator =
    // otherIncome + taxableSS only) attributed the RMD's entire tax to SS for a
    // post-73 client with little other income. Mirrors growth-formula.ts.
    const ordinaryBaseline = rmdAmount + otherIncome;
    const ssTaxableBaseline = taxInfoFinal.taxableSS;
    const residualDenominator = ordinaryBaseline + ssTaxableBaseline;
    const federalTaxOnSSVal = residualDenominator > 0 && ssTaxableBaseline > 0
      ? Math.round(federalTaxOnOrdinaryAndSS * ssTaxableBaseline / residualDenominator)
      : 0;
    const federalTaxOnOrdinaryIncomeVal = federalTaxOnOrdinaryAndSS - federalTaxOnSSVal;
    const stateTaxOnSSVal = residualDenominator > 0 && ssTaxableBaseline > 0
      ? Math.round(stateTaxOnOrdinaryAndSS * ssTaxableBaseline / residualDenominator)
      : 0;
    const stateTaxOnOrdinaryIncomeVal = stateTaxOnOrdinaryAndSS - stateTaxOnSSVal;

    const bracket = determineTaxBracket(taxInfoFinal.taxableIncome, filingStatus, year);
    const totalIncome = grossIncomeWithWithdrawal + ssIncome;
    const irmaaTier = irmaaTierFromLookback;
    const federalTaxBracket = getMarginalBracket(taxInfoFinal.taxableIncome, filingStatus, year);

    results.push({
      year,
      age,
      spouseAge: survivor ? null : spouseAge,
      filingStatus,
      traditionalBalance: iraBalance,
      rothBalance,
      taxableBalance,
      rmdAmount,
      conversionAmount,
      ssIncome,
      pensionIncome: 0,
      otherIncome,
      totalIncome,
      federalTax: federalResult.totalTax + ltcgTax,
      stateTax: stateResult.totalTax,
      niitTax: 0,
      irmaaSurcharge,
      totalTax,
      taxableSS: taxInfoFinal.taxableSS,
      netWorth: iraBalance + rothBalance + taxableBalance,
      advisoryFee: yearAdvisoryFee,
      rothManagedBalance,
      // Extended fields for adjustable columns
      traditionalBOY: boyIRA,
      rothBOY: boyRoth,
      taxableBOY: boyTaxable,
      traditionalGrowth: iraInterest,
      rothGrowth: rothInterest,
      taxableGrowth: taxableInterest, // interest earned on the reinvested-RMD taxable account ('reinvested' mode); 0 for cash/spent
      productBonusApplied: 0, // Bonus applied at year 0 only (in initial balance)
      premiumBonusApplied: 0,
      anniversaryBonusApplied: 0,
      magi,
      agi: taxInfoFinal.agi,
      standardDeduction: deductions,
      seniorBonusDeduction: taxInfoFinal.seniorBonusDeduction,
      taxableIncome: taxInfoFinal.taxableIncome,
      federalTaxBracket,
      irmaaTier,
      preferentialIncome,
      ltcgTax,
      // Attribution: split the residual ordinary+SS tax by taxable-income share,
      // with the forced RMD counted as ordinary income (see ordinaryBaseline above).
      federalTaxOnSS: federalTaxOnSSVal,
      federalTaxOnConversions: dispFederalConvTax,
      federalTaxOnOrdinaryIncome: federalTaxOnOrdinaryIncomeVal + ltcgTax,
      stateTaxOnSS: stateTaxOnSSVal,
      stateTaxOnConversions: dispStateConvTax,
      stateTaxOnOrdinaryIncome: stateTaxOnOrdinaryIncomeVal,
      // The IRS sees the full IRA distribution this year — RMD + conversion +
      // any tax pulled from the IRA. Stored field reflects all three so
      // downstream display (Conversion Details, etc.) shows the correct
      // gross distribution number.
      totalIRAWithdrawal: rmdAmount + totalIRAWithdrawal,
      taxesPaidFromIRA: conversionTaxFromIRA,
      taxesPaidExternally: conversionTaxExternal,
      earlyWithdrawalPenalty,
      earlyPenaltyFromIra: penaltyFromIra || undefined,
    });
  }

  // Tax-credit carryforward pool — post-pass over the completed results (no-op
  // when the client has no credit).
  applyTaxCreditCarryforward(results, client.tax_credits);

  return results;
}

/**
 * Calculate combined account interest for formula scenario
 * Per specification, interest accrues on both IRA and Roth after conversion
 */
export function calculateFormulaInterest(
  iraBeginning: number,
  conversionAmount: number,
  rothBeginning: number,
  rateOfReturn: number
): { iraInterest: number; rothInterest: number; totalInterest: number } {
  // IRA earns interest on remaining balance after conversion
  const iraAfterConversion = iraBeginning - conversionAmount;
  const iraInterest = Math.round(iraAfterConversion * rateOfReturn);

  // Roth earns interest on beginning balance + new conversion
  const rothAfterConversion = rothBeginning + conversionAmount;
  const rothInterest = Math.round(rothAfterConversion * rateOfReturn);

  return {
    iraInterest,
    rothInterest,
    totalInterest: iraInterest + rothInterest
  };
}
