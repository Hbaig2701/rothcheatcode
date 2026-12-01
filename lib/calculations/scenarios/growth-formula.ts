import type { Client } from '@/lib/types/client';
import type { YearlyResult } from '../types';
import { getAgeAtYearOffset, getBirthYear, ssStartYearFraction } from '../utils/age';
import { calculateFederalTax, calculateTaxableIncome } from '../modules/federal-tax';
import { calculateStateTax } from '../modules/state-tax';
import { getEffectiveDeduction } from '@/lib/data/standard-deductions';
import { applyTaxCreditCarryforward } from '../utils/tax-credits';
import { getStateTaxRate } from '@/lib/data/states';
import { getNonSSIIncomeForYear, getTaxExemptIncomeForYear, getPreferentialIncomeForYear } from '../utils/income';
import { calculateIRMAAWithLookback, calculateIRMAAHeadroom, calculateIRMAAHeadroomToTarget } from '../modules/irmaa';
import {
  calculateMAGI,
  getMarginalBracket,
  computeTaxableIncomeWithSS,
  calculateSSAwareOptimalConversion,
  calculateSSAwareIRAWithdrawalPlan,
  calculateConversionTaxWithSS,
} from '../tax-helpers';
import { calculateRMD } from '../modules/rmd';
import { ALL_PRODUCTS, isNoAnnuityProduct, type FormulaType } from '@/lib/config/products';
import { getEffectiveGrowthRiderFee, getEffectiveGrowthRiderFeeYears, getEffectiveCumulativePenaltyFree, getEffectiveRateSchedule, rateFromSchedule, getEffectiveAnniversaryBonus } from '../resolvers/product-resolver';
import { resolveWithdrawalsForYear, earlyWithdrawalPenaltyOnIRA } from '../utils/withdrawals';
import { getAdvisoryFeeRate, advisoryFeeCharge } from '../utils/advisory-fee';
import { managedRothShare, managedRothGrowthRate } from '../utils/aum-destination';
import { brokerageInterest, nextTaxableCash } from '../utils/taxable-cash';
import { makeSurvivorResolver, householdSocialSecurity } from '../utils/widow';
import type { CustomProductRow } from '@/lib/products/types';
import { makeBasisYear } from '../utils/ira-basis';

/**
 * Run Growth FIA Formula scenario: Roth conversions with FIA product features
 *
 * Implements the Growth FIA calculation logic:
 * - Applies upfront bonus at issue (using client.bonus_percent)
 * - Strategic Roth conversions (optimized, fixed amount, or full)
 * - Compound growth at rate_of_return
 * - Anniversary bonus on remaining IRA balance (years 1-3)
 * - Surrender value calculation based on surrender schedule
 * - Tax calculation on conversions
 *
 * Order of operations each year:
 * 1. Conversion (reduce IRA, increase Roth)
 * 2. Growth (apply rate_of_return)
 * 3. Anniversary bonus (apply to IRA if within bonus years)
 * 4. Surrender value (apply surrender charge to IRA)
 */
export function runGrowthFormulaScenario(
  client: Client,
  startYear: number,
  projectionYears: number,
  customProduct?: CustomProductRow | null
): YearlyResult[] {
  const results: YearlyResult[] = [];

  const clientAge = client.age ?? 62;
  const contractRate = (client.rate_of_return ?? 7) / 100;
  // Post-contract rate: rate applied after the surrender period ends.
  // Defaults to the contract rate if not set (renewal rate assumption).
  const postContractRate = ((client.post_contract_rate ?? client.rate_of_return ?? 7)) / 100;

  // "No Annuity" preset (blueprint_type === 'none'): force EVERY annuity mechanic
  // off at the engine level, regardless of any stale field values left on the
  // client from a previously-selected annuity product. This makes 'none' a
  // guaranteed plain compound-growth Roth conversion — defense-in-depth so a
  // leaked bonus/surrender/anniversary/rider can never silently apply.
  const isNoAnnuity = isNoAnnuityProduct(client.blueprint_type);

  // Apply upfront premium bonus at issue
  const bonusPercent = isNoAnnuity ? 0 : (client.bonus_percent ?? 0);
  const initialValue = client.qualified_account_value ?? 0;
  // Principal protection floor: if enabled, the annuity AV can never drop
  // below the initial premium (less any cumulative withdrawals/conversions).
  // This is the standard FIA principal-protection guarantee.
  const protectInitialPremium = !isNoAnnuity && client.protect_initial_premium === true;
  // Industry standard FIA guarantee protects premium + upfront bonus, not just
  // the pre-bonus deposit. This matches the iraBalance starting value below.
  const initialPremium = Math.round(initialValue * (1 + bonusPercent / 100));
  let cumulativeWithdrawn = 0; // conversions + RMDs + taxes taken from IRA
  let iraBalance = Math.round(initialValue * (1 + bonusPercent / 100));
  // Read client's EXISTING Roth + Taxable balances so the Growth FIA engine
  // matches the symmetry already present in baseline.ts / formula.ts / GI
  // engine. Without this, advisors with clients who have pre-existing Roth
  // or brokerage balances saw the strategy side under-count those buckets
  // (rothBalance ignored compound growth on their existing Roth, and the
  // taxable account was treated as "phantom external" funds for conversion
  // taxes instead of the real money sitting on the client's balance sheet).
  // Roth balance compounds via rothInterest (~line 588), so starting it at
  // the client's value lets the existing Roth grow tax-free alongside any
  // conversions. Starting the taxable balance at the client's real value lets
  // the engine honestly model conversion taxes draining the brokerage, instead
  // of pretending those dollars came from nowhere.
  // The taxable bucket DOES earn interest in 'reinvested' mode, at the
  // baseline/market rate rather than the contract rate (see taxableInterest
  // further down) — this comment previously said it did not, and carried a TODO
  // that had already been completed. Stale comment corrected 2026-10-05 after it
  // sent an independent re-derivation of the advisory fee chasing a phantom bug.
  let rothBalance = client.roth_ira ?? 0;
  let taxableBalance = client.taxable_accounts ?? 0;
  // Idle RMD cash inside taxableBalance ('cash' mode only) — see utils/taxable-cash.ts.
  let taxableCash = 0;
  // Running balance of ONLY the Roth dollars that came from conversions into the
  // mirrored Roth annuity (excludes any pre-existing external Roth IRA above).
  // Used as the base for the anniversary bonus on converted money — see
  // anniversaryBonusFollowsConversion below. Starts at 0: the external Roth was
  // never in the annuity, so it never earns the carrier bonus.
  let rothMirrorBalance = 0;
  // MANAGED Roth sleeve — the share of converted dollars the advisor manages in
  // an advisory account rather than the annuity, growing at its own rate. This
  // is what `aum_allocation_percent` means when `aum_destination` is 'roth':
  // the money IS converted (bracket- and IRMAA-aware, through this engine's
  // normal optimizer) and the advisory account is simply where it lands. Both
  // values are 0 for every other client, which keeps this byte-identical.
  // See lib/calculations/utils/aum-destination.ts.
  const managedShare = managedRothShare(client);
  const managedGrowthRate = managedRothGrowthRate(client);
  let rothManagedBalance = 0;

  // Look up the product preset early so we can fall back to preset defaults
  // when the client record is missing fields. This guards against legacy
  // client rows saved before the picker reliably populated anniversary fields —
  // without the fallback, a Phased Bonus Growth client with null anniversary
  // values would silently model as a no-anniversary product.
  const productConfig = ALL_PRODUCTS[client.blueprint_type as FormulaType];

  // Anniversary bonus (e.g., Phased Bonus Growth: 4% at end of years 1, 2, 3).
  // Shared with the PDF's Contract Details so both always agree.
  const anniversaryBonus = getEffectiveAnniversaryBonus(client);
  const anniversaryBonusPercent = anniversaryBonus.percent / 100;
  const anniversaryBonusYears = anniversaryBonus.years;
  // Per-product: does the anniversary bonus keep crediting on Roth-converted
  // money (mirrored Roth annuity)? Confirmed true for EquiTrust (phased-bonus-
  // growth); false everywhere else until each carrier is confirmed. Read from
  // the preset only (not a client field) so it can't be toggled per client.
  const bonusFollowsConversion = productConfig?.defaults.anniversaryBonusFollowsConversion ?? false;

  // Surrender schedule (array of charge percentages by year)
  const surrenderSchedule = isNoAnnuity ? null : (client.surrender_schedule ?? null);

  // Rider fee — the scenario's own rider_fee_percent wins, then the custom
  // product, then the system preset. Charged for riderFeeYears (below).
  const riderFeePercent = isNoAnnuity ? 0 : getEffectiveGrowthRiderFee(
    client.blueprint_type as FormulaType,
    customProduct,
    client.rider_fee_percent
  );
  const surrenderYears = isNoAnnuity ? 0 : (client.surrender_years ?? 0);
  // Years the rider/product fee runs: the surrender period unless the product
  // says otherwise (fee_duration 'lifetime' or a year count).
  const riderFeeYears = isNoAnnuity ? 0 : getEffectiveGrowthRiderFeeYears(customProduct, surrenderYears);

  // Advisory fee on managed balances (Traditional + Roth + taxable). Distinct
  // from riderFeePercent above, which is the CARRIER's charge on the annuity:
  // this is the advisor's own fee, and it is what lets a client convert 100% to
  // a Roth and still be billed on it (aum_allocation_percent can't express that
  // — at 100% nothing converts). The matching baseline charge is applied in
  // baseline.ts and defaults to ON, so the comparison stays symmetric. 0 when
  // the feature is off, which keeps every existing client byte-identical.
  // See lib/calculations/utils/advisory-fee.ts.
  const advisoryFeeRate = getAdvisoryFeeRate(client, 'strategy');

  // SSI parameters (per spec, SSI is treated as tax-exempt but still displayed)
  const primarySsStartAge = client.ssi_payout_age ?? client.ss_start_age ?? 67;
  const primarySsAmount = client.ssi_annual_amount ?? client.ss_self ?? 0;
  const spouseSsStartAge = client.spouse_ssi_payout_age ?? 67;
  const spouseSsAmount = client.spouse_ssi_annual_amount ?? client.ss_spouse ?? 0;
  // Only carry spouse data when the filer is actually married. Stops a stale
  // spouse_age from leaking into the year-by-year table after an advisor
  // switches a client back to single/HoH.
  const isMarriedFiler = client.filing_status === 'married_filing_jointly'
    || client.filing_status === 'married_filing_separately';
  const initialSpouseAge = isMarriedFiler ? (client.spouse_age ?? null) : null;
  const ssiColaRate = 0.02;

  // Birth year for RMD calculation (SECURE 2.0: RMD age depends on birth year)
  const currentYear = new Date().getFullYear();
  const birthYear = client.date_of_birth
    ? getBirthYear(client.date_of_birth)
    : currentYear - clientAge;

  // RMD treatment for remaining IRA balance when conversions don't fully deplete
  const rmdTreatment = client.rmd_treatment ?? 'reinvested';

  // Tax payment source: 'from_ira' means the IRA pays its own taxes
  // (conversion is grossed down); 'from_taxable' means taxes are paid externally
  // Conversion-tax funding source. 'from_ira' pays the conversion tax from the
  // IRA (with gross-up). We ALSO fall back to the IRA when the advisor chose
  // 'from_taxable' but the client has NO taxable account ($0) to draw from: for
  // a $0-taxable client "pay from taxable" has no funding source, so the
  // conversion tax was being silently clamped to $0 (the taxableBalance floor),
  // making conversions look tax-free and the tax bracket irrelevant to lifetime
  // wealth (~160 clients affected — overwhelmingly the default from_taxable +
  // $0 taxable). Funding from the IRA is what actually happens — you can't pay a
  // tax bill from a $0 account. The report shows a banner explaining this.
  // Clients WITH a real taxable balance are unchanged.
  const payTaxFromIRA = client.tax_payment_source === 'from_ira'
    || (client.taxable_accounts ?? 0) <= 0;

  // Tax rates
  const maxTaxRate = client.max_tax_rate ?? 24;
  const stateTaxRateDecimal = client.state_tax_rate !== undefined && client.state_tax_rate !== null
    ? client.state_tax_rate / 100
    : getStateTaxRate(client.state);

  // Conversion parameters
  const conversionType = client.conversion_type ?? 'optimized_amount';
  const fixedConversionAmount = client.fixed_conversion_amount ?? 0;
  // Total cap across all years for the 'partial_amount' conversion type.
  // 0 (or null) means "no partial cap" — but the type is only meaningful when > 0,
  // so we treat 0 as effectively no_conversion in that branch below.
  const targetPartialAmount = client.target_partial_amount ?? 0;
  // When true, cap each year's IRA withdrawal for conversion (conversion + tax-from-IRA)
  // at penalty_free_percent × beginning-of-year IRA. Models Allianz/American Equity-style
  // contracts where conversions can't exceed the free-withdrawal allowance without
  // triggering surrender charges. Only applies during the surrender period — after the
  // contract ends, conversions are unconstrained.
  const respectPenaltyFreeLimit = !isNoAnnuity && (client.respect_penalty_free_limit ?? false);
  const penaltyFreePercent = client.penalty_free_percent ?? 10;
  // 'tax_only' (default, legacy behavior) caps only the tax dollars paid
  // from the IRA. 'all_distributions' is the strict reading: conversion +
  // RMD + tax-from-IRA all count, so the conversion itself must be sized
  // down to keep total outflow under cap.
  const penaltyFreeScope = client.penalty_free_scope ?? 'tax_only';
  const yearsToDefer = client.years_to_defer_conversion ?? 0;
  const conversionStartAge = clientAge + yearsToDefer;
  const conversionEndAge = client.end_age ?? 100;

  // Cumulative converted across the projection — used by 'partial_amount' to cap
  // total conversions. Outside the loop so it persists across years.
  let cumulativeConverted = 0;

  // Cumulative (accumulating) free-withdrawal rule: some carriers (e.g. Athene
  // Performance Elite) let an unused penalty-free allowance carry into the next
  // year — 10% yr1, 20% yr2 if yr1 skipped — up to a ceiling (cumulative_percent).
  // penaltyFreeCarryPct holds the unused percentage-points carried from the prior
  // year; it's read when sizing this year's cap and refreshed at year-end. Only
  // meaningful for products whose config enables it and only while the penalty-
  // free cap is actually active (surrender period + respect_penalty_free_limit).
  const cumulativePF = isNoAnnuity
    ? { enabled: false, maxPercent: 0 }
    : getEffectiveCumulativePenaltyFree(customProduct);
  // Per-year variable growth schedule (e.g. Delaware Momentum Growth / VersaGain):
  // when the product carries one, each year's annuity + Roth growth follows the
  // schedule instead of the flat contract rate. null ⇒ flat-rate behavior, exactly
  // as before (opt-in, product-scoped). Applied on both strategy and baseline sides
  // so the comparison isolates the tax decision, not a return difference.
  const rateSchedule = isNoAnnuity ? null : getEffectiveRateSchedule(customProduct);
  // Extra percentage-points that can accumulate ABOVE the base penalty-free % —
  // e.g. base 10% + room 10% = 20% ceiling. Generalizes to multi-year products
  // (base 10%, ceiling 30% ⇒ room 20%): the carry can grow to `cumulativeRoom`,
  // never more, so the allowance tops out at exactly maxPercent.
  const cumulativeFreeRoom = cumulativePF.enabled
    ? Math.max(0, cumulativePF.maxPercent - penaltyFreePercent)
    : 0;
  // Year-1 free-withdrawal % can differ from later years ('custom' rule with an
  // explicit year_1_custom_percent). Honor it so a skipped/partial year 1 carries
  // the RIGHT amount forward (else the flat 10% assumption corrupts the carry).
  const year1Rule = customProduct?.config?.withdrawals?.year_1_rule;
  const year1CustomPct = customProduct?.config?.withdrawals?.year_1_custom_percent;
  let penaltyFreeCarryPct = 0;

  // Income history for IRMAA 2-year lookback
  const incomeHistory = new Map<number, number>();
  // MAGI with no IRA distributions, conversions or AUM pulls — other income +
  // SS only. Same basis as baseline.ts, so both sides charge only the IRMAA the
  // IRA activity causes (iraAttributableIrmaa).
  const noIraIncomeHistory = new Map<number, number>();
  // Survivor filing per year (widow modeling — utils/widow.ts).
  const survivorFor = makeSurvivorResolver(client);

  // After-tax IRA basis (Form 8606) still to recover — utils/ira-basis.ts.
  let iraBasisRemaining = Math.max(0, client.ira_basis ?? 0);

  for (let yearOffset = 0; yearOffset < projectionYears; yearOffset++) {
    const year = startYear + yearOffset;
    const age = getAgeAtYearOffset(clientAge, yearOffset);

    // Beginning of Year balances
    const boyIRA = iraBalance;
    const boyRoth = rothBalance;
    const boyTaxable = taxableBalance;
    const boyTaxableCash = taxableCash;

    // Primary SSI income (with COLA)
    // SS is entered in TODAY'S dollars. COLA years = min(yearOffset, age - startAge):
    // a client already collecting at the projection start grows only from the start
    // (yearOffset) — anchoring to (age - startAge) would re-apply COLA already baked
    // into their current benefit and over-state it. A future collector still grows
    // from the claim age (age - startAge = 0 at claim), matching the entered amount.
    const primarySsIncome = age >= primarySsStartAge
      ? Math.round(primarySsAmount * Math.pow(1 + ssiColaRate, Math.min(yearOffset, age - primarySsStartAge)) * ssStartYearFraction(client, 'client', age, primarySsStartAge, yearOffset))
      : 0;

    // Spouse SSI income (with COLA) — MFJ only
    let spouseSsIncome = 0;
    if (client.filing_status === 'married_filing_jointly' && spouseSsAmount > 0) {
      const currentSpouseAge = initialSpouseAge !== null ? initialSpouseAge + yearOffset : 0;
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
    const ssIncome = householdSocialSecurity(primarySsIncome, spouseSsIncome, survivor);

    // Other income for bracket calculations (year-specific from income table)
    const otherIncome = getNonSSIIncomeForYear(client, year);
    // Tax-exempt non-SSI income (hoisted so it can be reused by the IRMAA
    // constraint block below without recomputing).
    // Preferential income (capital gains / qualified dividends rows): already
    // excluded from otherIncome; taxed below at the flat LTCG rate; counted
    // toward MAGI + SS provisional income by riding along in taxExemptNonSSI,
    // which every downstream MAGI/provisional path consumes.
    const preferentialIncome = getPreferentialIncomeForYear(client, year);
    const ltcgTax = Math.round(preferentialIncome * ((client.ltcg_rate ?? 15) / 100));
    // Income taxed in another engine but part of this client's MAGI (AUM pulls —
    // see utils/aum-magi.ts). Counts toward the IRMAA headroom + lookback only.
    const externalMagiIncome = client.external_magi_income_by_year?.[year] ?? 0;
    const taxExemptNonSSI = getTaxExemptIncomeForYear(client, year) + preferentialIncome;

    // Standard deduction (age-adjusted)
    const currentSpouseAgeForDeduction = !survivor && initialSpouseAge !== null ? initialSpouseAge + yearOffset : undefined;
    const deductions = getEffectiveDeduction(filingStatus, age, currentSpouseAgeForDeduction, year, client.additional_deductions);

    // Step 0: Calculate the RMD requirement if the client is old enough and
    // still has a traditional IRA balance. This handles the case where
    // conversions don't fully deplete the IRA before RMD age.
    // SHORT-CIRCUIT: when rmds_handled_externally is true, the modeled bucket
    // is only part of the client's total IRA and RMDs are taken from a separate
    // bucket not modeled here. Skip entirely so RMDs don't eat into the
    // conversion target (e.g., Greg Stopp's Policar case: $1.3M target was
    // landing at $1.17M because RMDs were drawing from the same bucket).
    const rmdRequired = client.rmds_handled_externally
      ? 0
      : Math.min(calculateRMD({ age, traditionalBalance: boyIRA, birthYear }).rmdAmount, boyIRA);

    // Step 0b: Voluntary withdrawals satisfy the RMD up to their amount (IRS
    // rule: any qualifying distribution counts toward that year's RMD; the
    // client doesn't take an RMD on top of a larger voluntary distribution).
    // Resolve voluntary against the FULL IRA balance, then net it against the
    // RMD requirement to derive the actual taxable IRA distribution this year.
    const wd = resolveWithdrawalsForYear(client, year, boyIRA, boyRoth);
    const iraWithdrawal = wd.iraPulled;
    const rothWithdrawal = wd.rothPulled;

    // forcedRmdShortfall: the extra forced distribution needed beyond what
    //   the voluntary already pulled (0 when voluntary covers the RMD).
    // effectiveIraDistribution: total taxable IRA distribution this year,
    //   = max(rmdRequired, iraWithdrawal). NEVER the additive sum.
    // rmdAmount (display field): keeps the legal-requirement meaning — what
    //   the IRS demanded this year — so the year-by-year RMD column stays
    //   informative regardless of whether voluntary covered it.
    const forcedRmdShortfall = Math.max(0, rmdRequired - iraWithdrawal);
    const rmdAmount = rmdRequired;
    const effectiveIraDistribution = iraWithdrawal + forcedRmdShortfall;
    const iraAfterDistribution = boyIRA - effectiveIraDistribution;
    const rothAfterWithdrawal = boyRoth - rothWithdrawal;

    // Existing taxable income (effective IRA distribution + other + taxable
    // SS) — used to seed marginal tax calculations and the SS-aware optimizer.
    // After-tax IRA basis (Form 8606): the tax-free share of every IRA dollar
    // out this year. Identity when the client has no basis, so everything
    // below is byte-identical for them. The growth rate mirrors iraGrowthRate
    // (Step 2) — the 8606 denominator is year-end value + distributions.
    const basisYr = makeBasisYear(
      iraBasisRemaining,
      boyIRA,
      (rateSchedule ? rateFromSchedule(rateSchedule, yearOffset) : null)
        ?? (surrenderYears === 0 || yearOffset < surrenderYears ? contractRate : postContractRate),
    );
    // Gross IRA dollars (on top of this year's RMD/withdrawal) ⇄ the taxable
    // income they add. Planners work in taxable dollars; conversions are gross.
    const taxableCap = (grossAmount: number) => basisYr.incTaxable(effectiveIraDistribution, grossAmount);
    const toGross = (taxableAmount: number) => basisYr.grossFor(effectiveIraDistribution, taxableAmount);

    const existingNonSSIncome = basisYr.taxable(effectiveIraDistribution) + otherIncome;
    const existingTaxInfo = computeTaxableIncomeWithSS({
      otherIncome: existingNonSSIncome,
      ssBenefits: ssIncome,
      taxExemptInterest: taxExemptNonSSI,
      deductions,
      filingStatus,
      age,
      spouseAge: currentSpouseAgeForDeduction,
      taxYear: year,
    });
    const existingTaxableIncome = existingTaxInfo.taxableIncome;
    // Same year with NO IRA money at all — basis for the RMD's marginal tax and
    // for the IRMAA the IRA activity causes.
    const noIraBasisTaxInfo = computeTaxableIncomeWithSS({
      otherIncome,
      ssBenefits: ssIncome,
      taxExemptInterest: taxExemptNonSSI,
      deductions,
      filingStatus,
      age,
      spouseAge: currentSpouseAgeForDeduction,
      taxYear: year,
    });
    noIraIncomeHistory.set(year, noIraBasisTaxInfo.agi + taxExemptNonSSI);

    // Helper: marginal conversion tax at a given conversion amount.
    // Uses SS-aware delta calculation so the extra tax from newly-taxable
    // SS (tax torpedo) is attributed to the conversion.
    const convTaxAt = (amount: number) =>
      calculateConversionTaxWithSS({
        conversionAmount: taxableCap(amount),
        otherIncome: existingNonSSIncome,
        ssBenefits: ssIncome,
        taxExemptInterest: taxExemptNonSSI,
        deductions,
        filingStatus,
        taxYear: year,
        age,
        spouseAge: currentSpouseAgeForDeduction,
        state: client.state ?? 'CA',
        stateTaxRateDecimal,
      });

    // Bracket-fill planners, basis-aware. Both planners treat every IRA dollar
    // as taxable, so hand them the TAXABLE capacity of the gross budget and map
    // their taxable answer back to the larger gross distribution it allows
    // (with 13% basis, filling the bracket converts ~15% more). Identity —
    // the exact original call — when there's no basis.
    const optimalConversion = (grossCap: number) => toGross(calculateSSAwareOptimalConversion({
      iraBalance: taxableCap(grossCap),
      otherIncome: existingNonSSIncome,
      ssBenefits: ssIncome,
      taxExemptInterest: taxExemptNonSSI,
      deductions,
      maxBracketRate: maxTaxRate,
      filingStatus,
      taxYear: year,
      age,
      spouseAge: currentSpouseAgeForDeduction,
    }));
    const withdrawalPlan = (grossCap: number) => {
      const p = calculateSSAwareIRAWithdrawalPlan({
        iraBalance: taxableCap(grossCap),
        otherIncome: existingNonSSIncome,
        ssBenefits: ssIncome,
        taxExemptInterest: taxExemptNonSSI,
        deductions,
        maxBracketRate: maxTaxRate,
        filingStatus,
        taxYear: year,
        age,
        spouseAge: currentSpouseAgeForDeduction,
        state: client.state ?? 'CA',
        stateTaxRateDecimal,
      });
      if (!basisYr.active) return p;
      // The plan's taxable withdrawal (conversion + tax) maps to a larger gross
      // pull; the tax is unchanged, the extra gross is all conversion.
      const tax = p.federalTaxFromIRA + p.stateTaxFromIRA;
      return { ...p, conversion: Math.max(0, toGross(p.conversion + tax) - tax) };
    };

    // Step 1: Handle Roth conversions (on IRA balance AFTER RMD has been taken)
    let conversionAmount = 0;
    let federalTax = 0;
    let stateTax = 0;

    // Carrier penalty-free cap: when respect_penalty_free_limit is true AND the
    // client is still inside the surrender period AND tax is paid from the IRA,
    // the contract limits how much can be DISTRIBUTED out of the policy in any
    // given year. Per advisor feedback (Joshua W., ticket 2b5ff7a4), the cap
    // does NOT restrict the conversion amount — a Roth conversion is an
    // intra-carrier transfer (Trad → Roth at the same carrier) and no money
    // physically leaves the contract. The only thing that trips the
    // penalty-free allowance is dollars actually distributed out of the policy,
    // which only happens when tax is paid from the IRA itself. When tax is
    // paid from outside funds, no cap applies.
    //
    // The cap therefore restricts taxesPaidFromIRA, not the conversion
    // ceiling. Any tax overflow above the cap is modeled as paid from external
    // funds (taxesPaidExternally on the YearlyResult). The conversion sizing
    // branches below run against the FULL physical IRA (iraAfterDistribution)
    // — the split happens after the conversion is sized.
    const inSurrenderPeriod = yearOffset < surrenderYears;
    // This year's BASE free-withdrawal %. Normally the flat penalty_free_percent
    // (e.g. 10%); in year 1, a 'custom' rule can override it with an explicit %.
    const baseAllowancePct =
      yearOffset === 0 && year1Rule === 'custom' && year1CustomPct != null && Number.isFinite(year1CustomPct)
        ? year1CustomPct
        : penaltyFreePercent;
    // Effective allowance = base + accumulated carry (bounded by cumulativeFreeRoom).
    // Built by ADDING a non-negative carry to the base, so it can never fall below
    // the base (a misconfigured maxPercent < base degrades to flat), and tops out at
    // exactly base + room = maxPercent. Carry is 0 for non-cumulative products.
    const effectiveAllowancePct = baseAllowancePct + Math.min(penaltyFreeCarryPct, cumulativeFreeRoom);
    // Tax cap (used in 'tax_only' scope): only the tax dollars from the IRA
    // count against the carrier's penalty-free allowance. Conversion runs
    // off the full physical IRA below.
    //
    // The allowance is a percentage of the CONTRACT's value. Under 'tax_only'
    // the conversion is an intra-contract transfer (see above) — the converted
    // money stays in the annuity, which is why it keeps the carrier's
    // anniversary bonus (Step 3b) and pays the rider fee on total AV (Step 3c).
    // So the base is the unconverted balance PLUS the in-annuity Roth
    // (rothMirrorBalance, which excludes any outside Roth IRA and the AUM
    // managed sleeve). Using the unconverted balance alone shrank the allowance
    // every year as money converted and dragged conversions out for a decade
    // (Dana Gibson / Chau Tran, ticket 9194bf6f: 11 years instead of 3).
    // 'all_distributions' keeps the unconverted base: that scope treats the
    // conversion itself as leaving the contract.
    const taxCapBase = boyIRA + Math.max(0, rothMirrorBalance);
    const taxCap = (respectPenaltyFreeLimit && inSurrenderPeriod && payTaxFromIRA)
      ? Math.round(taxCapBase * effectiveAllowancePct / 100)
      : Number.POSITIVE_INFINITY;
    // Outflow cap (used in 'all_distributions' scope): conversion +
    // effective IRA distribution + tax-from-IRA must all fit under the
    // allowance. The effective IRA distribution (= max(rmdRequired,
    // iraWithdrawal)) has already left the IRA before we got here, so it
    // comes off the cap first. Whatever's left is the room available for
    // the conversion (and any tax-from-IRA on it). We apply the cap even
    // when tax is paid externally — the conversion itself still physically
    // leaves the qualified IRA under the strict reading.
    const useOutflowCap =
      respectPenaltyFreeLimit &&
      inSurrenderPeriod &&
      penaltyFreeScope === 'all_distributions';
    const outflowCap = useOutflowCap
      ? Math.round(boyIRA * effectiveAllowancePct / 100)
      : Number.POSITIVE_INFINITY;
    // Conversion ceiling under the strict interpretation. Subtracts the
    // effective IRA distribution (whichever of forced RMD or voluntary is
    // larger) that already left the IRA. Can be negative if the distribution
    // alone exceeds the cap; in that case conversion = 0.
    const conversionRoomUnderOutflowCap = useOutflowCap
      ? Math.max(0, outflowCap - effectiveIraDistribution)
      : Number.POSITIVE_INFINITY;
    const effectiveIraForConversion = Math.min(
      iraAfterDistribution,
      conversionRoomUnderOutflowCap,
    );

    const shouldConvert = conversionType !== 'no_conversion' &&
                          age >= conversionStartAge &&
                          age <= conversionEndAge &&
                          effectiveIraForConversion > 100; // Skip dust balances

    // Flag: when we've already solved the from-IRA tax math exactly (e.g. for
    // full_conversion), skip the generic gross-down below to avoid shrinking
    // the conversion twice.
    let skipGrossDown = false;
    // Set when the penalty-free cap shrank a full/fixed conversion this year.
    // The strict outflow cap counts too: when it binds, whatever stays in the
    // IRA is held back BY the cap and must not be swept into the conversion.
    let conversionCapLimited = useOutflowCap && conversionRoomUnderOutflowCap < iraAfterDistribution;

    // --- IRMAA surcharge + after-tax forced RMD (computed BEFORE conversion
    // sizing so the self-consistent gross-up below can use the after-tax RMD).
    // IRMAA uses a 2-year MAGI lookback (reads only PRIOR years), and the
    // after-tax RMD depends only on the RMD + existing income — neither depends
    // on this year's conversion, so it's safe to compute here.
    let irmaaSurcharge = 0;
    let irmaaTier = 0;
    if (age >= 65) {
      const irmaaResult = calculateIRMAAWithLookback(year, incomeHistory, irmaaFilingStatus);
      irmaaSurcharge = irmaaResult.annualSurcharge;
      irmaaTier = irmaaResult.tier;
    }
    // IRMAA caused by IRA activity (conversions, RMDs, AUM pulls) — the
    // surcharge above what other income + SS alone would trigger. Debited from
    // wealth at year end. Previously the strategy's IRMAA was displayed but
    // never deducted, so conversion-driven IRMAA was free (Barbara M-B 2026-11).
    const irmaaWithoutIra = age >= 65
      ? calculateIRMAAWithLookback(year, noIraIncomeHistory, irmaaFilingStatus).annualSurcharge
      : 0;
    const iraAttributableIrmaa = Math.max(0, irmaaSurcharge - irmaaWithoutIra);
    // After-tax forced RMD available to fund the conversion tax (Kwanza Ellis
    // RMD-funds-tax, v64). Same method/basis as baseline.ts: the forced RMD's
    // MARGINAL fed+state tax (Tax(no conversion) − Tax(no IRA money)), its
    // pro-rata slice when a voluntary withdrawal shares the distribution.
    const fedStateTaxAt = (taxableIncome: number) =>
      calculateFederalTax({ taxableIncome, filingStatus, taxYear: year }).totalTax
      + calculateStateTax({ taxableIncome, state: client.state ?? 'CA', filingStatus, overrideRate: stateTaxRateDecimal }).totalTax;
    const rmdMarginalFedStateTax = forcedRmdShortfall > 0
      ? Math.max(0, fedStateTaxAt(existingTaxableIncome) - fedStateTaxAt(noIraBasisTaxInfo.taxableIncome))
      : 0;
    const rmdAttributableTax = effectiveIraDistribution > 0
      ? Math.round(rmdMarginalFedStateTax * forcedRmdShortfall / effectiveIraDistribution)
      : 0;
    const afterTaxForcedRmd = forcedRmdShortfall - rmdAttributableTax;

    // Self-consistent gross-up: when the conversion tax is paid from the IRA and
    // funded ENTIRELY from the IRA (no carrier penalty-free cap routing overflow
    // external, and not the all-distributions outflow cap), the tax must be
    // computed on the FULL conversion-attributable distribution (conversion + the
    // extra pull to cover the tax), because the extra pull is itself a taxable
    // distribution (tax-on-the-tax). The prior full/fixed solvers taxed only the
    // conversion → over-converted and under-pulled the tax (James Cunningham:
    // owed $415,930 but pulled $295,803).
    //
    // irmaa_threshold was excluded here until 2026-09-25 on the theory that the
    // later IRMAA cap would invalidate the tax set here. It doesn't: that cap
    // runs AFTER this sizing and re-plans against its own ceiling, so IRMAA
    // still binds. What the exclusion actually did was route those clients down
    // the legacy path, which sizes conversion + the FULL tax to the bracket
    // instead of funding the tax from the after-tax RMD first — the same
    // RMD double-count the F6 fix removed everywhere else. Result: every
    // IRMAA-constrained, tax-from-IRA client under-converted once RMDs began
    // (Merrit Strunk / Teresa Barron, ticket 85f722c5). Verified after removal:
    // IRMAA-binding and auto-clamp cases are byte-identical; only the
    // IRMAA-not-binding case changes, and it now fills the bracket exactly.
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
    // full_conversion / fixed_amount use their self-consistent solvers under the
    // tax-only penalty-free cap too. Excluding them (the taxCap gate above) sent
    // them down the legacy path, which prices the tax on the conversion ALONE;
    // the extra pull that funds the tax is itself a taxable distribution, so the
    // year's tax bill came out higher than what was withdrawn to pay it and the
    // difference was never debited anywhere (Dana Gibson / Chau Tran, ticket
    // 9194bf6f: Full + cap owed $154,782 in year 1 and paid $111,000). The cap
    // is enforced on the self-consistent tax further down, by shrinking the
    // total distribution until its tax fits the allowance. optimized/partial keep
    // their planner path (already correct under the cap) — this flag only
    // feeds the draining branches.
    // The strict 'all_distributions' outflow cap is included too: there the
    // conversion room (effectiveIraForConversion) is already bounded to the
    // allowance, and the self-consistent solver prices the tax on the whole
    // distribution inside it. The legacy solver it used to take priced the tax on
    // the conversion alone, so the tax on the pull that funds the tax was booked
    // but never debited (~3.5% of the conversion each capped year; BonusRev
    // test, Nov 2026) — the same bug fixed for tax_only above.
    // irmaa_threshold included too (Nov 2026): the Chris Cavanna coupling — the
    // drain set the tax for emptying the IRA, then the IRMAA cap clawed back
    // only the conversion — is handled in the IRMAA block, which now caps the
    // WHOLE self-consistent distribution and re-prices its tax. The legacy path
    // these clients used left the tax on the tax unpaid (~$68K pre-RMD on $800K)
    // and let the tax pull push MAGI past the IRMAA ceiling.
    const useSelfConsistentDrain = payTaxFromIRA;
    // Set when full/fixed produced an authoritative self-consistent tax, so the
    // generic convTaxAt(conversion) recompute below doesn't clobber it.
    let selfConsistentTaxFromIra = false;
    // Set when the optimized/partial planner produced the tax on the FULL
    // distribution (conversion + gross-up pull). Same situation as the flag
    // above, and the display split below must treat it the same way.
    let planAlreadySetTax = false;

    if (shouldConvert) {
      // Determine conversion amount based on type
      if (conversionType === 'full_conversion') {
        if (payTaxFromIRA) {
          // Special case: "empty the IRA" when taxes are paid from the IRA.
          // Two regimes depending on whether the carrier tax-cap binds:
          //   - Regime A (cap not binding, or cap = ∞): conv + tax(conv) =
          //     iraAfterDistribution. Iterative solver. Tax is fully internal.
          //   - Regime B (cap binding): conv = iraAfterDistribution - taxCap.
          //     The IRA distributes exactly (conv + taxCap) =
          //     iraAfterDistribution (still "empties" the IRA in carrier
          //     terms), and the tax overflow (tax(conv) − taxCap) is funded
          //     externally. Conversion stays as large as physically possible;
          //     only the tax dollars trip the cap.
          // Detection: try Regime B first. If tax(iraAfterDistribution −
          // taxCap) > taxCap, we're genuinely cap-bound. Otherwise fall
          // through to Regime A.
          let useRegimeB = false;
          // Regime B (tax overflow → external) only applies in the legacy
          // 'tax_only' scope. In 'all_distributions' mode there is no
          // overflow concept — the conversion itself has already been
          // bounded above (effectiveIraForConversion = min(iraAfterDistribution,
          // outflowCap - effectiveIraDistribution)), so Regime A's solver
          // handles it cleanly.
          if (taxCap !== Number.POSITIVE_INFINITY && !useOutflowCap && !useSelfConsistentDrain) {
            const tryConv = Math.max(0, effectiveIraForConversion - taxCap);
            const tryTaxes = convTaxAt(tryConv);
            if (tryTaxes.federalTax + tryTaxes.stateTax > taxCap) {
              conversionAmount = tryConv;
              useRegimeB = true;
            }
          }
          if (!useRegimeB && useSelfConsistentDrain) {
            // Regime A (self-consistent): empty the IRA. The ENTIRE post-RMD IRA
            // is distributed; the whole amount (conversion + the extra pull that
            // funds the tax) is taxable, so the conversion tax is computed on the
            // full distribution — convTaxAt(effectiveIra) — not on the conversion
            // alone. The tax is funded from the after-tax RMD first; only the
            // shortfall is an EXTRA pull. conversion = IRA − extra pull. This is
            // the fix for the over-conversion / under-funded-tax bug (James
            // Cunningham: owed $415,930 but only pulled $295,803).
            const { federalTax: fF, stateTax: sF } = convTaxAt(effectiveIraForConversion);
            federalTax = fF;
            stateTax = sF;
            const extraNeeded = Math.max(0, (fF + sF) - Math.max(0, afterTaxForcedRmd));
            conversionAmount = Math.max(0, effectiveIraForConversion - extraNeeded);
            selfConsistentTaxFromIra = true;
          } else if (!useRegimeB) {
            // Legacy iterative solver — kept for the carrier penalty-free / outflow
            // cap cases the self-consistent branch excludes (taxCap finite or
            // useOutflowCap). Solves conv + tax(conv) = IRA.
            let solved = effectiveIraForConversion * (1 - (maxTaxRate / 100 + stateTaxRateDecimal));
            for (let i = 0; i < 5; i++) {
              const { federalTax: fTax, stateTax: sTax } = convTaxAt(solved);
              solved = effectiveIraForConversion - fTax - sTax;
            }
            conversionAmount = Math.max(0, Math.round(solved));
            const { federalTax: fcVerifyF, stateTax: fcVerifyS } = convTaxAt(conversionAmount);
            const fcResidual = effectiveIraForConversion - conversionAmount - fcVerifyF - fcVerifyS;
            if (fcResidual > 0 && fcResidual < 50000) {
              conversionAmount += fcResidual;
            }
          }
          skipGrossDown = true;
        } else {
          conversionAmount = effectiveIraForConversion;
        }
      } else if (conversionType === 'fixed_amount' && fixedConversionAmount > 0) {
        // Fixed amount: convert specified amount per year (or remaining balance if less).
        if (payTaxFromIRA && useSelfConsistentDrain) {
          // Self-consistent gross-up. The client converts a fixed X to Roth; the
          // tax is also pulled from the IRA, and that pull is itself taxable, so
          // the conversion tax = convTaxAt(X + extraPull). The tax is funded from
          // the after-tax RMD first; extraPull = max(0, tax − afterTaxRMD). These
          // are coupled (extraPull depends on tax depends on extraPull), so we
          // iterate to the fixed point. If X + extraPull can't fit in the IRA,
          // fall back to emptying it (same as full_conversion, self-consistent).
          const R = Math.max(0, afterTaxForcedRmd);
          let convX = Math.min(fixedConversionAmount, effectiveIraForConversion);
          let extraPull = 0;
          let tF = 0, tS = 0;
          for (let i = 0; i < 12; i++) {
            const t = convTaxAt(convX + extraPull);
            tF = t.federalTax; tS = t.stateTax;
            const newExtra = Math.max(0, tF + tS - R);
            if (convX + newExtra > effectiveIraForConversion) {
              // Not enough room for the fixed conversion + its tax → empty the IRA.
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
          federalTax = tF;
          stateTax = tS;
          selfConsistentTaxFromIra = true;
          skipGrossDown = true;
        } else if (payTaxFromIRA) {
          // Legacy path — carrier penalty-free / outflow cap cases.
          const estEffRate = maxTaxRate / 100 + stateTaxRateDecimal;
          const maxConvWithTax = Math.floor(effectiveIraForConversion / (1 + estEffRate));
          if (maxConvWithTax < fixedConversionAmount) {
            let solved = effectiveIraForConversion * (1 - estEffRate);
            for (let i = 0; i < 5; i++) {
              const { federalTax: fTax, stateTax: sTax } = convTaxAt(solved);
              solved = effectiveIraForConversion - fTax - sTax;
            }
            conversionAmount = Math.max(0, Math.round(solved));
            const { federalTax: verifyFTax, stateTax: verifySTax } = convTaxAt(conversionAmount);
            const residual = effectiveIraForConversion - conversionAmount - verifyFTax - verifySTax;
            if (residual > 0 && residual < 50000) {
              conversionAmount += residual;
            }
          } else {
            conversionAmount = fixedConversionAmount;
          }
          skipGrossDown = true;
        } else {
          conversionAmount = Math.min(fixedConversionAmount, effectiveIraForConversion);
        }
      } else if (conversionType === 'optimized_amount' || conversionType === 'partial_amount') {
        // optimized_amount: fill up to target bracket ceiling with SS taxation
        // correctly accounted for (tax torpedo).
        // partial_amount: same as optimized, but cap the per-year conversion so
        // cumulative across all years doesn't exceed targetPartialAmount.

        // For partial_amount, compute the remaining headroom against the cap.
        // Once we've converted the full target, no more conversions happen.
        const partialRemaining = conversionType === 'partial_amount'
          ? Math.max(0, targetPartialAmount - cumulativeConverted)
          : Number.POSITIVE_INFINITY;

        // Cap the iraBalance fed into the planner by the remaining cap AND the
        // carrier penalty-free cap.
        //
        // UNITS: `partialRemaining` is a NET target — the Roth dollars still owed
        // against target_partial_amount, which is what `cumulativeConverted`
        // tracks. But the value handed to the planner is a GROSS withdrawal
        // budget: when tax is paid from the IRA, the planner splits it into
        // conversion + tax_from_IRA (both land on the 1099-R). Passing the net
        // target straight through therefore spent the target on tax as well as
        // conversion, so each year converted only ~(1 − effective rate) of what
        // it should and the target took many extra years to reach.
        // (Jorge Tola / Mela Desai: a $300k target converted $207,430 in year 1
        // instead of $259,434 — 300,000 × (1 − 0.3086) — then dribbled out over
        // six years instead of finishing in two.)
        //
        // Gross the remaining net target up by the effective rate so the planner
        // receives a budget whose CONVERSION portion is the target. When tax is
        // paid from a taxable account there is no split, the planner's output is
        // the conversion, and the divisor is 1 — byte-identical to before.
        const partialGrossUpDivisor = payTaxFromIRA
          ? Math.max(0.1, 1 - (maxTaxRate / 100 + stateTaxRateDecimal))
          : 1;
        const partialBudget = Number.isFinite(partialRemaining)
          ? partialRemaining / partialGrossUpDivisor
          : Number.POSITIVE_INFINITY;
        const cappedIra = Math.min(effectiveIraForConversion, partialBudget);

        if (cappedIra <= 0) {
          // Cap exhausted — no conversion this year
          conversionAmount = 0;
          federalTax = 0;
          stateTax = 0;
          skipGrossDown = true;
        } else if (payTaxFromIRA && useSelfConsistent) {
          // F6 fix (mirror of formula.ts): RMD-funded bracket fill. The
          // conversion fills the target bracket; the conversion tax is funded
          // from the after-tax RMD first (v64), so only the tax BEYOND the RMD
          // pulls EXTRA taxable dollars and shrinks the fillable room. The
          // full_conversion / fixed_amount branches already credit
          // afterTaxForcedRmd; the optimized/partial branch previously sized
          // conversion + the FULL tax to the bracket via the planner, double-
          // counting the RMD and under-converting once RMDs begin (audit F6).
          // taxable distribution that fills the bracket = conversion + extraPull
          // = bracketRoom; extraPull = max(0, tax(bracketRoom) − afterTaxRMD).
          const R = Math.max(0, afterTaxForcedRmd);
          const bracketRoom = optimalConversion(cappedIra);
          const tFull = convTaxAt(bracketRoom);
          const extraPull = Math.max(0, tFull.federalTax + tFull.stateTax - R);
          conversionAmount = Math.max(0, Math.min(bracketRoom - extraPull, cappedIra));
          federalTax = tFull.federalTax;
          stateTax = tFull.stateTax;
          skipGrossDown = true;
        } else if (payTaxFromIRA) {
          // Plan the full IRA withdrawal (conversion + tax) as a single
          // bracket-filling distribution. The planner's "total withdrawal"
          // is what the IRS sees on the 1099-R; splitting into conversion
          // and tax_from_IRA happens after the bracket check, so both are
          // correctly below the ceiling. This is the self-consistent
          // replacement for the legacy `conversion × (1 − rate)` haircut.
          const plan = withdrawalPlan(cappedIra);
          conversionAmount = plan.conversion;
          federalTax = plan.federalTaxFromIRA;
          stateTax = plan.stateTaxFromIRA;
          skipGrossDown = true;
        } else {
          conversionAmount = optimalConversion(cappedIra);
        }

        // Belt-and-braces: never convert past the remaining net target. With the
        // gross-up above the planner should land at or under it (a bracket-room
        // limit only ever produces LESS), but clamp anyway so target_partial_amount
        // is a hard ceiling on Roth dollars regardless of which branch ran. Scale
        // the tax with the conversion so the pair stays self-consistent.
        if (conversionType === 'partial_amount' && conversionAmount > partialRemaining) {
          conversionAmount = partialRemaining;
          if (payTaxFromIRA) {
            // Re-solve the tax for the trimmed conversion. Scaling it by
            // partialRemaining/conversion kept the AVERAGE rate, but the trimmed
            // dollars came off the top bracket, so the scaled tax exceeded what
            // the final recompute charges and the excess left the IRA unbooked
            // (~$1.6K on a $400K target, BonusRev test Nov 2026). Same fixed
            // point as the fixed_amount solver: the pull that funds the tax is
            // itself taxable; the self-consistent path credits the after-tax RMD.
            const R = useSelfConsistent ? Math.max(0, afterTaxForcedRmd) : 0;
            let extraPull = 0;
            let tF = 0, tS = 0;
            for (let i = 0; i < 12; i++) {
              const t = convTaxAt(conversionAmount + extraPull);
              tF = t.federalTax; tS = t.stateTax;
              const newExtra = Math.max(0, tF + tS - R);
              if (Math.abs(newExtra - extraPull) <= 1) { extraPull = newExtra; break; }
              extraPull = newExtra;
            }
            federalTax = tF;
            stateTax = tS;
          } else {
            federalTax = 0;
            stateTax = 0;
          }
        }
      }

      // IRMAA threshold constraint (applies to ALL conversion methods as a
      // global ceiling). When enabled AND client is 63+, cap conversion so
      // MAGI doesn't push into a higher IRMAA tier. IRMAA uses a 2-year
      // lookback and kicks in at 65, so conversions at 63+ are the ones that
      // matter. Before 63, no IRMAA constraint.
      if (client.constraint_type === 'irmaa_threshold' && age >= 63 && conversionAmount > 0) {
        // All values here are in CENTS (engine operates in cents throughout).
        // Pre-conversion MAGI = baseline taxable + tax-exempt + SSI (no conversion yet).
        // Effective IRA distribution covers both forced RMD and voluntary
        // (whichever is larger) without double-counting them.
        const preConversionGrossTaxable = basisYr.taxable(effectiveIraDistribution) + otherIncome;
        const preConversionMagi =
          calculateMAGI(preConversionGrossTaxable, taxExemptNonSSI) +
          primarySsIncome + spouseSsIncome + externalMagiIncome;

        // Two-stage headroom calculation:
        //
        //   1. Try the advisor's selected target tier (0 = Standard, 5 = Tier 5).
        //      Returns positive headroom when achievable, Infinity for Tier 5
        //      (no cap), or negative when MAGI is already past the target tier.
        //
        //   2. If the target is infeasible (negative headroom), auto-clamp to
        //      "current tier" semantics — fall back to calculateIRMAAHeadroom
        //      which returns the distance to the next tier from current MAGI.
        //      This is the "don't make it worse" interpretation: the advisor
        //      asked the impossible, so the engine still constrains conversions
        //      from pushing MAGI even higher than they already are. A dashboard
        //      warning surfaces this auto-clamp so the advisor knows it happened.
        //
        // Pre-2026-06-05 behavior used calculateIRMAAHeadroom only — the same
        // "stay in your current tier" fallback applied in every case, with no
        // way for the advisor to pick a higher target. The new target-tier
        // selector + this two-stage logic preserves the old behavior whenever
        // the target is infeasible AND gives the advisor agency when it isn't.
        // target_irmaa_tier is a string enum ("standard" | "tier_1" | ... |
        // "tier_5") that maps to the numeric tier index 0-5. Default to
        // "standard" (the most conservative — matches old engine behavior for
        // clients who were sitting in Standard, which was the vast majority).
        const targetTierStr = client.target_irmaa_tier ?? 'standard';
        const targetTier = (
          { standard: 0, tier_1: 1, tier_2: 2, tier_3: 3, tier_4: 4, tier_5: 5 } as const
        )[targetTierStr] ?? 0;
        const targetHeadroom = calculateIRMAAHeadroomToTarget(
          preConversionMagi,
          filingStatus,
          targetTier,
          year,
        );
        let irmaaHeadroom: number;
        if (!Number.isFinite(targetHeadroom)) {
          // Target Tier 5 — no IRMAA cap.
          irmaaHeadroom = Infinity;
        } else if (targetHeadroom > 0) {
          // Target is achievable this year.
          irmaaHeadroom = targetHeadroom;
        } else {
          // Target is infeasible — auto-clamp to client's actual current
          // tier so conversions don't push MAGI higher than necessary.
          irmaaHeadroom = calculateIRMAAHeadroom(
            preConversionMagi,
            filingStatus,
            year,
          );
        }

        // If headroom is Infinity (target Tier 5 or client past top tier),
        // further conversions don't increase IRMAA — skip cap. If headroom
        // is zero or negative even after auto-clamp (which can happen when
        // current MAGI is exactly on a tier boundary), also skip cap.
        if (Number.isFinite(irmaaHeadroom) && irmaaHeadroom > 0) {
          // Leave 1-cent buffer since IRMAA uses cliff thresholds.
          // Headroom is in MAGI (taxable) dollars; with basis a larger gross
          // distribution fits under it. toGross is the identity without basis.
          const irmaaCap = toGross(Math.max(0, irmaaHeadroom - 1));

          // For internal tax + optimized_amount: MAGI is increased by the FULL
          // IRA withdrawal (conversion + tax withheld), not just the conversion.
          // The headroom therefore bounds the TOTAL withdrawal, not the
          // conversion alone. If the planner's total withdrawal exceeds the
          // IRMAA cap, re-plan with the IRMAA cap as the effective IRA ceiling
          // — this lets the planner find a self-consistent (conv, tax) split
          // that respects both the bracket ceiling AND the IRMAA tier.
          //
          // For all other paths (external tax, or internal with full/fixed
          // conversion types), the subsequent tax recompute block rebuilds
          // fed/state tax against the capped conversion, so just capping
          // conversionAmount directly stays self-consistent.
          const usesPlan = payTaxFromIRA && skipGrossDown && (conversionType === 'optimized_amount' || conversionType === 'partial_amount');
          if (usesPlan) {
            const currentTotal = conversionAmount + federalTax + stateTax;
            if (currentTotal > irmaaCap) {
              // Also respect the partial cap if active
              const partialRemainingForIrmaa = conversionType === 'partial_amount'
                ? Math.max(0, targetPartialAmount - cumulativeConverted)
                : Number.POSITIVE_INFINITY;
              const cappedPlan = withdrawalPlan(Math.min(effectiveIraForConversion, irmaaCap, partialRemainingForIrmaa));
              conversionAmount = cappedPlan.conversion;
              federalTax = cappedPlan.federalTaxFromIRA;
              stateTax = cappedPlan.stateTaxFromIRA;
            }
          } else if (selfConsistentTaxFromIra) {
            // full/fixed self-consistent: MAGI grows by the whole distribution
            // D = conversion + the extra pull for tax (the part of the tax the
            // after-tax RMD funds isn't new income). Cap D at the headroom and
            // re-price its tax, then split it back into conversion + pull — so
            // the tax set by the drain solver is never left assuming a bigger
            // conversion than the one made (Chris Cavanna).
            const R = Math.max(0, afterTaxForcedRmd);
            const D = conversionAmount + Math.max(0, federalTax + stateTax - R);
            if (D > irmaaCap) {
              const t = convTaxAt(irmaaCap);
              federalTax = t.federalTax;
              stateTax = t.stateTax;
              conversionAmount = Math.max(0, irmaaCap - Math.max(0, federalTax + stateTax - R));
              conversionCapLimited = true;
            }
          } else {
            conversionAmount = Math.min(conversionAmount, irmaaCap);
          }
        }
      }

      // Carrier penalty-free TAX cap (tax_only scope, tax paid from the IRA).
      // The tax dollars pulled from the IRA must fit within the penalty-free
      // allowance (taxCap = penalty_free_percent × BOY IRA). The legacy behavior
      // kept the full bracket-filling conversion and routed the tax overflow to
      // EXTERNAL funds — but a `from_ira` client has no external funds, so that
      // silently broke the "limit conversion so tax ≤ 10%" intent and showed a
      // huge external tax payment the client never makes (Joshua Williamson,
      // re: Jim Nelson). Fix: size the conversion DOWN until its IRA tax fits the
      // cap, keeping everything inside the IRA (no external overflow). Mirrors the
      // IRMAA re-plan above — re-plan with a reduced balance so the (conversion,
      // tax) split stays self-consistent (gross-up preserved). Only the
      // optimized/partial planner path needs this; full/fixed already solve the
      // conversion-vs-tax split against the cap above.
      const usesPlanForTaxCap = payTaxFromIRA && skipGrossDown &&
        (conversionType === 'optimized_amount' || conversionType === 'partial_amount');
      if (usesPlanForTaxCap && taxCap !== Number.POSITIVE_INFINITY && !useOutflowCap
          && conversionAmount > 0 && federalTax + stateTax > taxCap) {
        // Binary-search the largest input balance whose planned IRA tax ≤ taxCap.
        // Upper bound = current total withdrawal (conv + tax), which produced a
        // tax above the cap; lower bound 0. ~40 iterations → sub-dollar precision.
        let lo = 0;
        let hi = conversionAmount + federalTax + stateTax;
        let bestConv = 0, bestFed = 0, bestState = 0;
        for (let i = 0; i < 40; i++) {
          const mid = (lo + hi) / 2;
          const p = withdrawalPlan(mid);
          if (p.federalTaxFromIRA + p.stateTaxFromIRA <= taxCap) {
            bestConv = p.conversion;
            bestFed = p.federalTaxFromIRA;
            bestState = p.stateTaxFromIRA;
            lo = mid;
          } else {
            hi = mid;
          }
        }
        conversionAmount = bestConv;
        federalTax = bestFed;
        stateTax = bestState;
      }

      // Same penalty-free TAX cap for the non-planner conversion types
      // (fixed_amount, full_conversion). When the cap binds and tax is paid
      // from the IRA, size the conversion DOWN so its IRA tax fits the
      // allowance — rather than keeping the user-pinned / full conversion and
      // routing the tax overflow to external funds a from_ira client doesn't
      // have. The respect_penalty_free_limit checkbox is a hard "limit the
      // conversion" constraint that applies to EVERY conversion type. Tax here
      // is recomputed below via convTaxAt (planAlreadySetTax is false for these
      // types), so we only need to shrink conversionAmount. (Joshua Williamson
      // follow-up — full_conversion now spreads across years when the cap binds
      // instead of emptying the IRA in one over-cap year.)
      if (selfConsistentTaxFromIra && conversionAmount > 0 && taxCap !== Number.POSITIVE_INFINITY && !useOutflowCap
          && (conversionType === 'fixed_amount' || conversionType === 'full_conversion')
          && federalTax + stateTax > taxCap) {
        // Self-consistent version of the shrink below. federalTax/stateTax were
        // priced on the whole distribution D = conversion + extra pull, so the
        // cap must be met on THAT tax: find the largest D whose tax fits the
        // allowance, then split it back into conversion + pull exactly as the
        // solvers above do (tax funded from the after-tax RMD first).
        const R = Math.max(0, afterTaxForcedRmd);
        const currentD = conversionAmount + Math.max(0, federalTax + stateTax - R);
        let lo = 0, hi = currentD;
        for (let i = 0; i < 40; i++) {
          const mid = (lo + hi) / 2;
          const t = convTaxAt(mid);
          if (t.federalTax + t.stateTax <= taxCap) lo = mid; else hi = mid;
        }
        const capD = Math.floor(lo);
        const capTax = convTaxAt(capD);
        federalTax = capTax.federalTax;
        stateTax = capTax.stateTax;
        conversionAmount = Math.max(0, capD - Math.max(0, federalTax + stateTax - R));
        // The year is cap-limited: the residual sweep below must not fold the
        // remaining balance back in (it would convert past the allowance with
        // no tax pulled for it).
        conversionCapLimited = true;
      } else if (payTaxFromIRA && conversionAmount > 0 && taxCap !== Number.POSITIVE_INFINITY && !useOutflowCap
          && !selfConsistentTaxFromIra
          && (conversionType === 'fixed_amount' || conversionType === 'full_conversion')) {
        const capTax0 = convTaxAt(conversionAmount);
        if (capTax0.federalTax + capTax0.stateTax > taxCap) {
          let lo = 0, hi = conversionAmount;
          for (let i = 0; i < 40; i++) {
            const mid = (lo + hi) / 2;
            const t = convTaxAt(mid);
            if (t.federalTax + t.stateTax <= taxCap) lo = mid; else hi = mid;
          }
          conversionAmount = Math.floor(lo);
        }
      }

      // Handle tax payment from IRA (gross-down)
      // When taxes are paid from IRA, the total IRA withdrawal is (conversion + tax).
      // To keep the total withdrawal within the target amount, reduce the portion
      // that actually converts to Roth so there's room for the tax to be paid from the IRA.
      // Skip when full_conversion / fixed_amount / optimized_amount already solved
      // the conversion-vs-tax split exactly above (skipGrossDown=true).
      if (payTaxFromIRA && conversionAmount > 0 && !skipGrossDown) {
        const effectiveRate = maxTaxRate / 100 + stateTaxRateDecimal;
        conversionAmount = Math.round(conversionAmount * (1 - effectiveRate));
        conversionAmount = Math.min(conversionAmount, effectiveIraForConversion);
      }

      // Residual sweep, external-tax path. Same rule as the post-tax sweep
      // below (see its comment for the why and the thresholds), but it has to
      // run BEFORE the conversion tax is priced: when the tax is paid from the
      // taxable account, the account is debited for the tax on the conversion
      // as priced here, so a sweep that enlarges the conversion afterwards
      // leaves the tax on the swept dollars recognised in totalTax but never
      // paid by anyone (~$5.8K on a $20K sweep at 24%+5%). With no tax pulled
      // from the IRA there is no gross-down gap, so the residual is known now.
      if (!payTaxFromIRA
          && (conversionType === 'fixed_amount' || conversionType === 'full_conversion')
          && conversionAmount > 0) {
        const residualNow = Math.max(0, iraAfterDistribution - conversionAmount);
        const sweepLimitNow = Math.min(2500000, Math.max(500000, Math.round(conversionAmount * 0.10)));
        if (residualNow > 0 && residualNow <= sweepLimitNow) conversionAmount += residualNow;
      }

      // Calculate marginal taxes on conversion (SS-aware delta). Skip when the
      // planner already produced authoritative tax numbers — in that path, the
      // tax is computed against the full (conversion + tax-from-IRA) distribution,
      // which is what the IRS actually sees. Re-running convTaxAt(conversion)
      // here would overwrite it with tax-on-conversion-alone, re-introducing
      // the very bug the planner was added to fix.
      planAlreadySetTax = payTaxFromIRA && skipGrossDown && (conversionType === 'optimized_amount' || conversionType === 'partial_amount');
      if (conversionAmount > 0 && !planAlreadySetTax && !selfConsistentTaxFromIra) {
        const convTax = convTaxAt(conversionAmount);
        federalTax = convTax.federalTax;
        stateTax = convTax.stateTax;
      }
    }

    // Execute conversion (on IRA balance already reduced by RMD + voluntary withdrawal).
    // When payTaxFromIRA, the IRA pays the conversion tax — but only up to
    // the carrier tax cap (when the cap is active). Anything above the cap is
    // assumed paid from external funds and tracked as taxesPaidExternally
    // for downstream display. When the cap is ∞ (toggle off, or surrender
    // period over, or tax_payment_source = from_outside), the full tax goes
    // to either the IRA or to the implicit external bucket as before.
    const conversionTaxBeforeSplit = federalTax + stateTax;
    // Split tax between IRA and external. In 'tax_only' scope (legacy),
    // tax above the taxCap is funded externally. In 'all_distributions'
    // scope, the conversion was already sized so conv + tax fits under
    // the outflowCap — no overflow, no external bucket.
    const conversionTaxFromIRA = payTaxFromIRA
      ? (useOutflowCap
          ? conversionTaxBeforeSplit
          : Math.min(taxCap, conversionTaxBeforeSplit))
      : 0;
    const conversionTaxExternal = payTaxFromIRA
      ? Math.max(0, conversionTaxBeforeSplit - conversionTaxFromIRA)
      : 0;
    // RMD-funds-tax: the IRA-funded conversion tax is withheld from the forced
    // RMD's after-tax cash first; only the shortfall is pulled as an EXTRA
    // distribution beyond the RMD. The RMD already left the IRA (it's in
    // effectiveIraDistribution / iraAfterDistribution), so the portion of the
    // conversion tax funded by it must NOT re-deplete the IRA or be re-recognized
    // as additional income. conversionTaxFromIRA (gross) is retained for the
    // "taxes paid from IRA" display — the full tax IS paid with IRA dollars,
    // it just comes out of the RMD rather than on top of it.
    const conversionTaxFundedFromRmd = Math.min(conversionTaxFromIRA, Math.max(0, afterTaxForcedRmd));
    const extraPullForTax = conversionTaxFromIRA - conversionTaxFundedFromRmd;
    // Floor at 0: a traditional IRA balance can never go negative. In the
    // depletion year, the fixed_amount/full_conversion tax solvers can size
    // conversion + tax-from-IRA a few dollars above the remaining balance (an
    // iterative-solver rounding residual). Without this floor that tiny excess
    // makes iraAfterConversion negative, then line ~664 grows it by interest and
    // it compounds into a visibly negative "traditional IRA" in later years.
    // (Kwanza E. ticket: negative traditional IRA on a fixed-amount, tax-from-IRA
    // scenario.) Single choke point — covers every conversion type.
    let iraAfterConversion = Math.max(0, iraAfterDistribution - conversionAmount - extraPullForTax);
    // Residual sweep for draining conversion types. fixed_amount / full_conversion
    // are meant to empty the IRA, but when the tax is paid from the IRA the
    // gross-down leaves a sub-threshold crumb that then compounds at the contract
    // rate and dribbles out over many years as tiny "penny" conversions (Guillermo
    // Silesky: a 5-year schedule trailing $28 / $1 conversions into years 7–8).
    // Once only a small residual remains after a conversion, fold it into that
    // year's conversion so the schedule finishes cleanly instead of trailing.
    // The crumb scales with the conversion (it's the gross-down solver's
    // convergence gap), so the threshold must be RELATIVE — a flat dollar cutoff
    // misses by a hair on larger schedules (Guillermo Silesky: a $5,109 residual
    // slipped past a $5,000 cutoff and trailed $4k into year 6). Sweep when the
    // leftover is under 10% of the year's conversion, floored at $5k so small
    // schedules still sweep, and hard-capped at $25k so a cap-limited year (IRMAA
    // / penalty-free) never folds a materially large balance back in.
    // (External-tax path already swept above, before the tax was priced; here
    // this only fires for tax-from-IRA, where the crumb is the gross-down
    // solver's convergence gap. Known gap: the tax on THAT crumb is recognised
    // in totalTax but the emptied IRA can't fund it — bounded by the $25K cap.)
    const residualSweepLimit = Math.min(2500000, Math.max(500000, Math.round(conversionAmount * 0.10)));
    if ((conversionType === 'fixed_amount' || conversionType === 'full_conversion')
        && !conversionCapLimited
        && conversionAmount > 0 && iraAfterConversion > 0 && iraAfterConversion <= residualSweepLimit) {
      conversionAmount += iraAfterConversion;
      iraAfterConversion = 0;
    }
    // 10% early-withdrawal penalty on the tax pulled from the IRA under 59.5
    // (the conversion itself is penalty-exempt, IRC §72(t)(2)(A)(vi); the extra
    // withdrawal to cover the tax is not). Computed here — after the residual
    // sweep fixes this year's outflows — so it can be DEBITED: it's paid from
    // the IRA alongside the tax (a tax-from-IRA client has no outside cash), and
    // any part a drained IRA can't cover comes from taxable, then Roth (below).
    // Previously it was added to totalTax but debited from no balance, so
    // wealth/legacy ignored it. With after-tax basis only the taxable share of
    // the pull is penalized. (Second-order tax on the penalty dollars themselves
    // is not modeled.)
    const totalIraOutForPenalty = effectiveIraDistribution + conversionAmount + extraPullForTax;
    const conversionTaxPenalty =
      extraPullForTax > 0 && age < 60
        ? Math.round((basisYr.active && totalIraOutForPenalty > 0
            ? Math.round(extraPullForTax * basisYr.taxable(totalIraOutForPenalty) / totalIraOutForPenalty)
            : extraPullForTax) * 0.10)
        : 0;
    const conversionPenaltyFromIra = Math.min(conversionTaxPenalty, iraAfterConversion);
    iraAfterConversion -= conversionPenaltyFromIra;
    const conversionPenaltyUnfunded = conversionTaxPenalty - conversionPenaltyFromIra;
    // Basis released by everything that left the IRA this year (Form 8606),
    // after the residual sweep so a drained IRA releases all its basis.
    const iraBasisRecovered = basisYr.nontaxable(effectiveIraDistribution + conversionAmount + extraPullForTax);
    iraBasisRemaining = Math.max(0, iraBasisRemaining - iraBasisRecovered);
    const rothAfterConversion = rothAfterWithdrawal + conversionAmount;

    // Track cumulative withdrawals for the principal protection floor.
    // Effective IRA distribution already represents the total IRA pull
    // (max of RMD and voluntary, never the sum); the conversion + tax also
    // leave the contract.
    cumulativeWithdrawn += effectiveIraDistribution + conversionAmount + extraPullForTax + conversionPenaltyFromIra;
    // Track cumulative converted (used by 'partial_amount' to enforce the total cap)
    cumulativeConverted += conversionAmount;

    // Refresh the cumulative penalty-free carry-forward for next year. Carry the
    // portion of THIS year's allowance that went unused, capped at one base
    // year's worth (penaltyFreePercent) so the ceiling stays cumulative_percent.
    // Only accumulates while the cap regime is actually active this year; when
    // it's not (toggle off, surrender period over), the allowance can't carry.
    if (cumulativePF.enabled && boyIRA > 0) {
      const capActiveThisYear =
        respectPenaltyFreeLimit &&
        inSurrenderPeriod &&
        (penaltyFreeScope === 'all_distributions' || payTaxFromIRA);
      if (capActiveThisYear) {
        // Dollars that counted against the penalty-free allowance this year:
        // total physical IRA outflow under 'all_distributions', else just the
        // IRA-funded conversion tax under 'tax_only'.
        const penaltyFreeUsed =
          penaltyFreeScope === 'all_distributions'
            ? effectiveIraDistribution + conversionAmount + extraPullForTax
            : conversionTaxFromIRA;
        // Same base the cap used this year (contract value under 'tax_only').
        const allowanceBase = penaltyFreeScope === 'all_distributions' ? boyIRA : taxCapBase;
        const usedPct = Math.max(0, penaltyFreeUsed) / allowanceBase * 100;
        // Carry the unused portion of this year's allowance, bounded by the room
        // above the base (cumulativeFreeRoom) so the ceiling stays maxPercent —
        // including multi-year products where the room exceeds one base year.
        penaltyFreeCarryPct = Math.max(
          0,
          Math.min(cumulativeFreeRoom, effectiveAllowancePct - usedPct),
        );
      } else {
        penaltyFreeCarryPct = 0;
      }
    }

    // Step 2: Calculate interest AFTER conversion.
    // IRA (annuity) uses contract rate during the surrender period and the
    // post-contract (renewal) rate afterward. When there's no surrender period
    // configured, the contract rate applies forever (can't switch to renewal
    // if there's no contract to expire).
    // Roth is not part of the annuity — once converted, money lives in a
    // standard Roth IRA and should always grow at the main `rate_of_return`,
    // regardless of where the annuity is in its lifecycle.
    // When the product carries a per-year schedule, both the annuity and the
    // (in-annuity Roth) money follow that year's rate; otherwise the flat contract
    // / rate_of_return as before. rateSchedule is null for all non-scheduled
    // products, so this is byte-identical when the feature is off.
    const scheduledRate = rateSchedule ? rateFromSchedule(rateSchedule, yearOffset) : null;
    const iraGrowthRate = scheduledRate ?? (surrenderYears === 0 || yearOffset < surrenderYears
      ? contractRate
      : postContractRate);
    const iraInterest = Math.round(iraAfterConversion * iraGrowthRate);
    const rothGrowthRate = scheduledRate ?? ((client.rate_of_return ?? 7) / 100);
    // Roth interest is the sum of two sleeves: the managed one (this year's
    // share of the conversion plus what it already held, at its own rate) and
    // everything else (at the Roth rate). Withdrawals come out of the sleeve
    // pro-rata to its share of the Roth, the same way the annuity mirror below
    // handles them. managedShare is 0 unless aum_destination is 'roth', in which
    // case managedAfterConversion is 0, unmanagedAfterConversion collapses to
    // rothAfterConversion and rothInterest is byte-identical to before.
    const boyRothManaged = rothManagedBalance;
    const managedWithdrawal = boyRoth > 0
      ? Math.round(rothWithdrawal * boyRothManaged / boyRoth)
      : 0;
    // This year's conversion dollars going to the MANAGED account rather than
    // staying in the annuity. The mirrored Roth annuity (Step 3b) must exclude
    // them — see the note there.
    const managedConversionAmount = Math.round(conversionAmount * managedShare);
    const managedAfterConversion = Math.max(0, boyRothManaged - managedWithdrawal)
      + managedConversionAmount;
    const managedInterest = Math.round(managedAfterConversion * managedGrowthRate);
    const unmanagedAfterConversion = rothAfterConversion - managedAfterConversion;
    const rothInterest = Math.round(unmanagedAfterConversion * rothGrowthRate) + managedInterest;
    rothManagedBalance = managedAfterConversion + managedInterest;

    // Update balances
    iraBalance = iraAfterConversion + iraInterest;
    rothBalance = rothAfterConversion + rothInterest;

    // Step 2.5: The annual rider fee is applied further down (Step 3c), AFTER the
    // mirrored Roth-annuity balance is known — the fee is charged on the annuity's
    // TOTAL account value (Traditional + in-annuity Roth), not just the shrinking
    // un-converted Traditional balance. See Step 3c.

    // Step 3: Apply anniversary bonus to IRA (annuity AV) if within bonus years
    // yearOffset is 0-indexed: yearOffset 0 = first year of policy
    // Anniversary bonuses apply at end of years 1, 2, 3 (yearOffset 0, 1, 2)
    if (anniversaryBonusPercent > 0 && yearOffset < anniversaryBonusYears) {
      const anniversaryBonusAmount = Math.round(iraBalance * anniversaryBonusPercent);
      iraBalance = iraBalance + anniversaryBonusAmount;
    }

    // Step 3b: Anniversary bonus on CONVERTED (mirrored Roth annuity) money.
    // For products where the Roth conversion is done via a mirrored contract at
    // the same carrier (EquiTrust MarketEdge Bonus — Partial Tax Conversion),
    // the converted dollars stay inside the annuity and keep earning the
    // anniversary Accumulation Value bonus. Without this, the engine treats the
    // Roth as a plain Roth IRA (no bonus) and drops the bonus the moment money
    // converts — penalizing the strategy's whole point (convert early to lock in
    // tax-free growth). We track the converted (mirror) portion separately from
    // any pre-existing external Roth IRA, which must NEVER get the carrier bonus.
    // (Kwanza Ellis ticket, June 2026; verified vs EquiTrust PTC FAQ.)
    //
    // rothBalance above already grew the WHOLE Roth (external + mirror) at the
    // Roth rate, so here we only (a) recompute the mirror's own post-growth value
    // to use as the bonus base and (b) add the mirror's bonus on top of
    // rothBalance. When bonusFollowsConversion is false the bonus is 0, so
    // rothBalance is byte-identical to the prior behavior for every other product.
    const boyRothMirror = rothMirrorBalance;
    const mirrorWithdrawal = boyRoth > 0
      ? Math.round(rothWithdrawal * boyRothMirror / boyRoth)
      : 0;
    // Only the UNMANAGED share of the conversion stays inside the annuity. When
    // aum_destination is 'roth', managedConversionAmount of this year's
    // conversion was routed to an advisory account instead — those dollars left
    // the contract, so they can neither earn the carrier's anniversary bonus nor
    // keep paying its rider fee (the fee in Step 3c is charged on
    // iraBalance + rothMirrorBalance, so excluding them here correctly reduces
    // both). Without this the mirror received the FULL conversion while the
    // managed sleeve received its share as well, double-claiming the same
    // dollars: a client with 100% of the conversion managed away from the
    // annuity still earned the identical $486,708 of anniversary bonus as one
    // with none managed. managedConversionAmount is 0 for every product without
    // the Roth destination, so this is byte-identical for them.
    const mirrorAfterConversion = Math.max(0, boyRothMirror - mirrorWithdrawal)
      + (conversionAmount - managedConversionAmount);
    const mirrorPostGrowth = mirrorAfterConversion + Math.round(mirrorAfterConversion * rothGrowthRate);
    let rothMirrorBonus = 0;
    if (bonusFollowsConversion && anniversaryBonusPercent > 0 && yearOffset < anniversaryBonusYears) {
      rothMirrorBonus = Math.round(mirrorPostGrowth * anniversaryBonusPercent);
      rothBalance = rothBalance + rothMirrorBonus;
    }
    // Carry the mirror balance forward. Cap at the total Roth as a defensive
    // floor against rounding drift (the mirror is a strict subset of rothBalance).
    rothMirrorBalance = Math.min(mirrorPostGrowth + rothMirrorBonus, rothBalance);

    // Step 3c: Apply the annual rider fee for the full rider/surrender period.
    // The fee is charged on the annuity's TOTAL account value — the un-converted
    // Traditional balance PLUS any dollars converted IN-ANNUITY (the mirrored Roth
    // annuity, rothMirrorBalance). A Roth conversion inside an annuity re-characterizes
    // the money into a Roth annuity that stays in the contract and keeps paying the
    // rider fee; it does NOT make the fee vanish. Previously the fee was charged only
    // on iraBalance, so it wrongly dropped to $0 the year the IRA finished converting
    // — understating fees and overstating the strategy. (Stephen Gillman / Jorge Tola
    // ticket, July 2026.) rothMirrorBalance excludes any pre-existing EXTERNAL Roth
    // (which was never in the annuity), so the fee only ever touches in-annuity money.
    // We take the fee from the Traditional balance first, then from the Roth mirror
    // once the Traditional side is exhausted.
    let yearRiderFee = 0;
    if (riderFeePercent > 0 && yearOffset < riderFeeYears) {
      const annuityAccountValue = iraBalance + rothMirrorBalance;
      yearRiderFee = Math.round(annuityAccountValue * riderFeePercent);
      const feeFromIra = Math.min(iraBalance, yearRiderFee);
      iraBalance = iraBalance - feeFromIra;
      const feeFromRoth = yearRiderFee - feeFromIra;
      if (feeFromRoth > 0) {
        rothBalance = Math.max(0, rothBalance - feeFromRoth);
        rothMirrorBalance = Math.max(0, rothMirrorBalance - feeFromRoth);
      }
    }

    // Step 3.5: Principal protection floor (FIA guarantee).
    // The AV cannot fall below the initial premium minus any withdrawals taken.
    // Applies for the life of the contract. We model this as the entire
    // projection for simplicity — in practice the floor rarely binds because
    // FIAs credit 0% on down years, but it protects against rider fees eating
    // principal. Without this, a config with surrender_years=0 would silently
    // skip the guarantee entirely.
    if (protectInitialPremium) {
      const protectedFloor = Math.max(0, initialPremium - cumulativeWithdrawn);
      if (iraBalance < protectedFloor) {
        iraBalance = protectedFloor;
      }
    }

    // Step 3.6: Advisory fee on managed balances (Traditional + Roth here; the
    // taxable bucket is charged further down, once its own end-of-year balance
    // is known). Deliberately applied AFTER the principal-protection floor:
    // the FIA guarantee protects premium against the CARRIER's charges, not
    // against an advisory fee the client agreed to pay out of the contract.
    // Before Step 4 so the surrender value reflects the post-fee account value.
    // No tax effect — advisory fees aren't deductible post-TCJA and a fee paid
    // from an IRA out of its own assets isn't a taxable distribution, so none
    // of the tax math above re-computes.
    let yearAdvisoryFee = 0;
    if (advisoryFeeRate > 0) {
      const fee = advisoryFeeCharge(advisoryFeeRate, {
        traditional: iraBalance,
        roth: rothBalance,
        taxable: 0, // charged below, after the taxable bucket settles
      });
      iraBalance -= fee.traditional;
      // Money that leaves the contract to pay the advisory fee also lowers the
      // principal-protection floor, exactly like a withdrawal does. Without
      // this the guarantee would silently REFUND the fee every year on a
      // protected contract whose floor is binding: Step 3.5 would push the
      // balance back up to `initialPremium - cumulativeWithdrawn` the following
      // year, so the client would pay a fee that cost them nothing. The
      // carrier's guarantee protects premium against ITS charges and market
      // losses, not against dollars the client instructs out of the contract.
      cumulativeWithdrawn += fee.traditional;
      // Shrink the in-annuity (mirror) Roth by the same proportion the fee took
      // out of the total Roth, so the mirror stays a strict subset of
      // rothBalance — it is the base for the anniversary bonus and the rider
      // fee, and letting it drift above the total would over-credit both.
      if (fee.roth > 0 && rothBalance > 0) {
        const survivingShare = (rothBalance - fee.roth) / rothBalance;
        rothMirrorBalance = Math.round(rothMirrorBalance * survivingShare);
        // Same treatment for the managed sleeve: it is a subset of rothBalance
        // and must not drift above it once the fee has been taken.
        rothManagedBalance = Math.round(rothManagedBalance * survivingShare);
      }
      rothBalance -= fee.roth;
      yearAdvisoryFee += fee.total;
    }

    // Step 4: Calculate surrender value on IRA (annuity AV)
    let surrenderChargePercent: number | undefined;
    let surrenderValue: number | undefined;
    if (surrenderSchedule && surrenderSchedule.length > 0) {
      surrenderChargePercent = yearOffset < surrenderSchedule.length
        ? surrenderSchedule[yearOffset]
        : 0; // No charge after surrender period
      surrenderValue = Math.round(iraBalance * (1 - surrenderChargePercent / 100));
    }

    // Tax calculation details with proper SS taxation. When tax_payment_source
    // is 'from_ira', any tax withheld from the IRA is ALSO a taxable
    // distribution (same 1099-R), so it must be in the year's gross taxable
    // income. But the portion of the conversion tax funded from the RMD is
    // ALREADY counted inside effectiveIraDistribution (the gross RMD) — only the
    // EXTRA pull beyond the RMD is incremental income. Using extraPullForTax here
    // (rather than the full conversionTaxFromIRA) is what stops the from-IRA
    // double-count: the RMD's withholding isn't recognized twice.
    // Only the TAXABLE share of the year's IRA distributions is income (basis
    // is tax-free); identical to the gross sum when there's no basis.
    const grossNonSSIncome = basisYr.taxable(conversionAmount + extraPullForTax + effectiveIraDistribution) + otherIncome;
    const finalTaxInfo = computeTaxableIncomeWithSS({
      otherIncome: grossNonSSIncome,
      ssBenefits: ssIncome,
      taxExemptInterest: taxExemptNonSSI,
      deductions,
      filingStatus,
      age,
      spouseAge: currentSpouseAgeForDeduction,
      taxYear: year,
    });
    // Taxable non-SS income + gross SS, as before. With basis this excludes the
    // tax-free share (same as the baseline), because consumers like the widow
    // card read totalIncome − ssIncome as TAXABLE income.
    const totalIncome = grossNonSSIncome + ssIncome; // For display only
    const agi = finalTaxInfo.agi;
    // MAGI for IRMAA = AGI + tax-exempt interest (SSA POMS HI 01101.010). AGI
    // (finalTaxInfo.agi = otherIncome + TAXABLE SS) already includes only the
    // taxable portion of Social Security, so adding gross SS back overstated MAGI
    // by the non-taxable SS portion — counting the full benefit even in years SS
    // wasn't taxable — which inflated the IRMAA tier/surcharge and the 2-year
    // lookback. (Mark Nichols sample-client audit, 2026-07.)
    const magi = agi + taxExemptNonSSI;
    const standardDeduction = deductions;
    const taxableIncomeForTax = finalTaxInfo.taxableIncome;
    // Pass year so the bracket lookup uses the right inflation-adjusted thresholds.
    // Without year, the function defaults to 2026 — which made the year-by-year
    // display show much higher marginal brackets than the actual conversion math
    // was using (the conversion engine itself uses inflation-adjusted brackets).
    const federalTaxBracket = getMarginalBracket(taxableIncomeForTax, filingStatus, year);

    // Full federal/state tax on the year's total taxable income.
    const totalFederalTax = calculateFederalTax({
      taxableIncome: taxableIncomeForTax,
      filingStatus,
      taxYear: year,
    }).totalTax;
    const totalStateTax = calculateStateTax({
      taxableIncome: taxableIncomeForTax,
      state: client.state ?? 'CA',
      filingStatus,
      overrideRate: stateTaxRateDecimal,
    }).totalTax;

    // Preserve marginal conversion-tax attribution (captured above when
    // conversionAmount > 0) for display columns, then override the year's
    // full federal/state tax.
    // For the self-consistent full/fixed from-IRA path, `federalTax`/`stateTax`
    // here hold the tax on the FULL distribution (conversion + the gross-up
    // extra pull) — that's correct for the withholding (taxesPaidFromIRA, already
    // taken from the split above), but it OVERSTATES the "Fed/State Tax on
    // Conversions" display columns (which should be the tax on the converted
    // slice only; the gross-up dollars are an ordinary IRA distribution and their
    // tax belongs in the ordinary-income split). Recompute the conversion-only
    // attribution here so federalTaxOnConversions ≤ federalTaxOnIRAWithdrawal and
    // the residual ordinary/SS columns aren't squeezed to ~$0. (v66 regression.)
    const conversionOnlyTax = (selfConsistentTaxFromIra || planAlreadySetTax) && conversionAmount > 0
      ? convTaxAt(conversionAmount)
      : { federalTax, stateTax };
    const conversionFederalTax = conversionOnlyTax.federalTax;
    const conversionStateTax = conversionOnlyTax.stateTax;
    federalTax = totalFederalTax;
    stateTax = totalStateTax;

    // Marginal federal tax on the FULL year's IRA distribution.
    // = Tax(year with IRA distribution) − Tax(year without IRA distribution).
    // Captures the conversion-marginal tax PLUS the tax owed on the gross-up
    // dollars (which the existing federalTaxOnConversions excludes — it
    // only attributes the conversion-amount slice). Surfaced as a single
    // "Total Fed Tax on IRA Withdrawal" column so an advisor can show a
    // client the real tax-cost number for pulling X dollars out of the
    // IRA, without summing two display columns. (Robert R. ticket a1639792.)
    let federalTaxOnIRAWithdrawal = 0;
    const hasIraDistribution = conversionAmount + conversionTaxFromIRA + effectiveIraDistribution > 0;
    if (hasIraDistribution) {
      const noIraTaxInfo = computeTaxableIncomeWithSS({
        otherIncome, // wages / non-SSI ordinary income only — no IRA $
        ssBenefits: ssIncome,
        taxExemptInterest: taxExemptNonSSI,
        deductions,
        filingStatus,
        age,
        spouseAge: currentSpouseAgeForDeduction,
        taxYear: year,
      });
      const noIraFederalTax = calculateFederalTax({
        taxableIncome: noIraTaxInfo.taxableIncome,
        filingStatus,
        taxYear: year,
      }).totalTax;
      federalTaxOnIRAWithdrawal = Math.max(0, totalFederalTax - noIraFederalTax);
    }

    // Store MAGI for IRMAA 2-year lookback (used by FUTURE years' surcharge).
    // irmaaSurcharge / irmaaTier for THIS year were already computed above
    // (before the conversion-tax split) so the RMD-funds-tax math could use the
    // surcharge — IRMAA's 2-year lookback never reads the current year, so
    // computing it earlier is equivalent.
    incomeHistory.set(year, magi + externalMagiIncome);

    // 10% early withdrawal penalty. Two distinct triggers, each on its own:
    //   1. tax paid from the IRA when under 59.5 — the conversion itself is
    //      penalty-exempt (IRC §72(t)(2)(A)(vi)), but the extra withdrawal to
    //      cover taxes IS a taxable distribution subject to the 10%.
    //   2. voluntary IRA withdrawal scheduled by the advisor when under 59.5.
    // We use age < 60 as a proxy for "under 59.5" since we track integer ages.
    // The penalty applies to the EXTRA distribution pulled to cover taxes — not
    // the portion withheld from an RMD (RMDs are age 73+, never under 59.5, so
    // extraPullForTax == conversionTaxFromIRA whenever age < 60 anyway).
    // With after-tax basis only the TAXABLE share of a distribution is subject
    // to the 10% penalty (basis comes back penalty-free); every IRA dollar out
    // this year carries the same pro-rata share.
    const totalIraOut = effectiveIraDistribution + conversionAmount + extraPullForTax;
    const penaltyShare = (amount: number) => basisYr.active && totalIraOut > 0
      ? Math.round(amount * basisYr.taxable(totalIraOut) / totalIraOut)
      : amount;
    // conversionTaxPenalty: computed and debited at the IRA step above.
    const voluntaryWithdrawalPenalty = earlyWithdrawalPenaltyOnIRA(age, penaltyShare(iraWithdrawal));
    const earlyWithdrawalPenalty = conversionTaxPenalty + voluntaryWithdrawalPenalty;

    // Taxes paid from external funds (may reduce taxable balance — see below)
    // Flat LTCG tax on preferential income rides inside federalTax so lifetime
    // tax totals and the ordinary-income breakdown pick it up.
    federalTax += ltcgTax;
    const totalTax = federalTax + stateTax + irmaaSurcharge + earlyWithdrawalPenalty;

    // ---- Symmetric tax accounting between baseline and strategy ----
    // The taxable account previously absorbed every tax line in the strategy
    // (wage tax, SS tax, RMD tax) but the BASELINE engine only does that in
    // 'cash'/'reinvested' modes — in 'spent' mode the baseline keeps taxable
    // flat (baseline.ts:217). That asymmetry punished any 'spent'-mode client
    // who had real wages or other taxable income before/during their
    // conversion phase: the same wage tax got modeled on the strategy side
    // but ignored on the baseline side, dragging Lifetime Wealth After down
    // by tens to hundreds of thousands of dollars.
    //
    // Fix: in 'spent' mode, only deduct CONVERSION-related tax that's
    // genuinely paid from external/taxable funds (i.e. when payTaxFromIRA is
    // false). Non-conversion tax (wages, SS, RMD) is paid from the income
    // that generated it and exists identically in both scenarios — modeling
    // it on one side only is wrong. In 'cash'/'reinvested' modes, baseline
    // also deducts the full totalTax (lines 220/223 of baseline.ts) so we
    // keep the legacy behavior there to stay symmetric on both sides.
    // Only tax genuinely funded FROM the taxable brokerage reduces it:
    //   • conversion tax paid from external/taxable funds (payTaxFromIRA=false);
    //     conversion tax paid from the IRA never touches the brokerage.
    //   • the forced RMD's OWN attributable tax — netted out before it lands.
    // Tax on every OTHER income line (SS, wages, non-SSI) is funded by that
    // income itself, NOT the brokerage. This matches baseline.ts's option-B
    // fix so reinvested RMDs accumulate identically on both sides. Previously
    // this branch deducted the FULL totalTax (incl. SS/other-income tax),
    // understating the strategy's taxable account vs the baseline for
    // partial-conversion clients in reinvested mode (ticket 2a95f2e9 follow-up).
    const conversionFedStateTax = conversionFederalTax + conversionStateTax;
    const externalConversionTax = payTaxFromIRA ? 0 : conversionFedStateTax;
    // Forced-RMD attributable tax (rmdMarginalFedStateTax,
    // rmdAttributableTax, afterTaxForcedRmd) is computed ABOVE — before the
    // conversion-tax split — because the RMD-funds-tax logic needs the after-tax
    // RMD figure to decide how much of the conversion tax to fund from the RMD.
    // It's reused here for the reinvested-RMD taxable inflow. Same method/basis
    // as baseline.ts: the forced RMD's share of the NO-conversion ordinary tax.
    // The reinvested-RMD brokerage is a SIDE taxable account (not the FIA), so
    // it grows at the same market/comparison rate the baseline uses for its
    // taxable account — never the FIA contract rate. It grows in every mode;
    // only idle RMD cash ('cash' mode) earns nothing (v88 — see baseline.ts).
    // Clamp at $0 (Jorge V., ticket 809a5774) remains only as a defensive
    // floor and should virtually never bind now. Only the FORCED RMD shortfall
    // flows in — the voluntary IRA portion is presumed spent, matching the
    // voluntary-withdrawal semantics elsewhere in the engine.
    const taxableBrokerageRate = (client.baseline_comparison_rate ?? client.growth_rate ?? 7) / 100;
    const taxableInterest = brokerageInterest(boyTaxable, boyTaxableCash, taxableBrokerageRate);
    // Tax-credit savings are retained as cash in the taxable bucket: the dollars
    // the client did NOT send to the IRS this year stay with them. (Modeling
    // simplification: they land in taxable even when the tax would've been paid
    // from the IRA — net worth is correct to the dollar; only the bucket/growth
    // treatment is approximate.)
    // RMD-funds-tax (reinvested mode): when the conversion tax is withheld from
    // the RMD, those dollars go to the IRS — they do NOT also land in the
    // brokerage. Subtract the conversion tax funded from the RMD so the cash
    // isn't double-counted (in taxable AND paying the IRS). Conservation:
    // the IRA keeps the un-pulled tax; the brokerage receives that much less.
    const reinvestedRmdToTaxable = Math.max(0, afterTaxForcedRmd - conversionTaxFundedFromRmd);
    const desiredTaxableBalance = rmdTreatment === 'spent'
      ? boyTaxable + taxableInterest - externalConversionTax
      : boyTaxable + reinvestedRmdToTaxable + taxableInterest - externalConversionTax;
    taxableBalance = Math.max(0, desiredTaxableBalance);
    // Early-withdrawal penalty the drained IRA couldn't cover: taxable, then Roth.
    if (conversionPenaltyUnfunded > 0) {
      const fromTaxable = Math.min(conversionPenaltyUnfunded, taxableBalance);
      taxableBalance -= fromTaxable;
      rothBalance = Math.max(0, rothBalance - (conversionPenaltyUnfunded - fromTaxable));
      rothMirrorBalance = Math.min(rothMirrorBalance, rothBalance);
      rothManagedBalance = Math.min(rothManagedBalance, rothBalance);
    }
    // IRA-caused IRMAA is paid from this year's after-tax RMD cash first (in
    // 'reinvested'/'cash' that cash is already in the brokerage; in 'spent' it
    // is the spent RMD), then the brokerage, then the Roth — same order as
    // baseline.ts. The annuity is never drawn: an untracked IRA debit would
    // break the traditional-balance tie-out. Anything left (no RMD, brokerage
    // or Roth to draw on) goes unpaid, as it did before v87.
    let irmaaDue = iraAttributableIrmaa;
    if (rmdTreatment === 'spent') {
      irmaaDue -= Math.min(irmaaDue, Math.max(0, afterTaxForcedRmd - conversionTaxFundedFromRmd));
    }
    const irmaaFromTaxable = Math.min(irmaaDue, taxableBalance);
    taxableBalance -= irmaaFromTaxable;
    irmaaDue -= irmaaFromTaxable;
    const irmaaFromRoth = Math.min(irmaaDue, rothBalance);
    rothBalance -= irmaaFromRoth;
    rothMirrorBalance = Math.min(rothMirrorBalance, rothBalance);

    // Advisory fee on the taxable brokerage (the Traditional + Roth portion was
    // charged in Step 3.6, before the surrender value was struck).
    if (advisoryFeeRate > 0) {
      const taxableFee = advisoryFeeCharge(advisoryFeeRate, {
        traditional: 0,
        roth: 0,
        taxable: taxableBalance,
      });
      taxableBalance -= taxableFee.taxable;
      yearAdvisoryFee += taxableFee.total;
    }
    taxableCash = nextTaxableCash(rmdTreatment, boyTaxableCash, reinvestedRmdToTaxable, taxableBalance);

    // Product bonus applied this year. Two sources:
    //  1. Upfront premium bonus (year 0 only) — bonus_percent × initial deposit.
    //     Already baked into the starting iraBalance above (initialValue × (1 + bonus_percent)),
    //     but we surface it here so the year-by-year "Product Bonus" column shows
    //     the bonus the carrier actually credited in year 0. Without this, products
    //     with a one-time premium bonus (e.g., Vesting Bonus Growth, 14% upfront)
    //     showed $0 in every year of the table even though the bonus was applied,
    //     making advisors think the bonus wasn't being honored.
    //  2. Anniversary bonus (years 1..anniversaryBonusYears) — applied to the
    //     post-conversion + post-interest IRA balance per the contract.
    //  3. Anniversary bonus on the converted (mirrored Roth annuity) money
    //     (rothMirrorBonus, EquiTrust-style) when anniversaryBonusFollowsConversion.
    const upfrontBonusThisYear = yearOffset === 0
      ? Math.round(initialValue * bonusPercent / 100)
      : 0;
    const anniversaryBonusThisYear = anniversaryBonusPercent > 0 && yearOffset < anniversaryBonusYears
      ? Math.round((iraAfterConversion + iraInterest) * anniversaryBonusPercent)
      : 0;
    const productBonusApplied = upfrontBonusThisYear + anniversaryBonusThisYear + rothMirrorBonus;

    // Calculate display growth/interest for each account.
    // traditionalGrowth excludes the upfront premium bonus — that bonus is
    // applied at issue (it's already in the starting iraBalance), not earned
    // as growth during year 0. It's surfaced in productBonusApplied for the
    // bonus column. Only anniversary bonuses count as in-year growth credits.
    const traditionalGrowth = iraInterest + anniversaryBonusThisYear;
    const rothGrowth = rothInterest + rothMirrorBonus;
    const taxableGrowth = taxableInterest; // brokerage interest (excludes idle RMD cash in 'cash' mode)

    // Tax component breakdown. Marginal conversion tax was computed above
    // (conversionFederalTax / conversionStateTax). The remainder is split
    // between ordinary (RMD + other) and the taxable-SS portion.
    const federalTaxOnConversions = conversionFederalTax;
    const stateTaxOnConversions = conversionStateTax;
    const residualFederalTax = Math.max(0, federalTax - federalTaxOnConversions);
    const residualStateTax = Math.max(0, stateTax - stateTaxOnConversions);
    const ordinaryBaseline = basisYr.taxable(effectiveIraDistribution) + otherIncome;
    const ssTaxableBaseline = finalTaxInfo.taxableSS;
    const residualDenominator = ordinaryBaseline + ssTaxableBaseline;
    const federalTaxOnSS = residualDenominator > 0 && ssTaxableBaseline > 0
      ? Math.round(residualFederalTax * ssTaxableBaseline / residualDenominator)
      : 0;
    const federalTaxOnOrdinaryIncome = residualFederalTax - federalTaxOnSS;
    const stateTaxOnSS = residualDenominator > 0 && ssTaxableBaseline > 0
      ? Math.round(residualStateTax * ssTaxableBaseline / residualDenominator)
      : 0;
    const stateTaxOnOrdinaryIncome = residualStateTax - stateTaxOnSS;

    const currentSpouseAge = initialSpouseAge !== null ? initialSpouseAge + yearOffset : null;

    results.push({
      year,
      age,
      spouseAge: survivor ? null : currentSpouseAge,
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
      federalTax,
      stateTax,
      niitTax: 0,
      irmaaSurcharge,
      totalTax,
      taxableSS: finalTaxInfo.taxableSS,
      netWorth: iraBalance + rothBalance + taxableBalance,
      surrenderChargePercent,
      surrenderValue,
      // Extended fields for adjustable columns
      traditionalBOY: boyIRA,
      rothBOY: boyRoth,
      taxableBOY: boyTaxable,
      traditionalGrowth,
      rothGrowth,
      taxableGrowth,
      productBonusApplied,
      premiumBonusApplied: upfrontBonusThisYear,
      anniversaryBonusApplied: anniversaryBonusThisYear + rothMirrorBonus,
      iraBasisRecovered,
      iraBasisRemaining,
      magi,
      agi,
      standardDeduction,
      // OBBA senior bonus is applied INSIDE computeTaxableIncomeWithSS but is not
      // part of `deductions`/standardDeduction, so it must be surfaced separately
      // or the report's AGI − Deduction won't equal Taxable Income (every other
      // scenario already stamps it; this one was missed).
      seniorBonusDeduction: finalTaxInfo.seniorBonusDeduction,
      taxableIncome: taxableIncomeForTax,
      federalTaxBracket,
      irmaaTier,
      preferentialIncome,
      ltcgTax,
      federalTaxOnSS,
      federalTaxOnConversions,
      federalTaxOnOrdinaryIncome,
      stateTaxOnSS,
      stateTaxOnConversions,
      stateTaxOnOrdinaryIncome,
      // Total dollars that physically left the IRA this year: conversion +
      // the effective IRA distribution (max of RMD and voluntary) + only the
      // EXTRA tax pull beyond the RMD. Conversion tax withheld from the RMD is
      // already inside effectiveIraDistribution, so it isn't added again
      // (RMD-funds-tax fix — prevents the from-IRA over-distribution).
      totalIRAWithdrawal: conversionAmount + extraPullForTax + effectiveIraDistribution,
      federalTaxOnIRAWithdrawal,
      taxesPaidFromIRA: conversionTaxFromIRA,
      taxesPaidExternally: conversionTaxExternal,
      penaltyFreeAllowanceBase: penaltyFreeScope === 'all_distributions' ? boyIRA : taxCapBase,
      earlyWithdrawalPenalty,
      earlyPenaltyFromIra: conversionPenaltyFromIra || undefined,
      iraWithdrawal,
      rothWithdrawal,
      riderFee: yearRiderFee,
      advisoryFee: yearAdvisoryFee,
      rothManagedBalance,
    });
  }

  // Apply the tax-credit carryforward pool as a post-pass over the completed
  // results — offsets each year's federal tax and retains the savings as cash.
  // No-op when the client has no credit (byte-identical for existing clients).
  applyTaxCreditCarryforward(results, client.tax_credits);

  return results;
}
