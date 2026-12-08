import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { runSimulation, createSimulationInput, runGuaranteedIncomeSimulation, runGrowthSimulation, runAumScenario } from '@/lib/calculations';
import { requestedFromQualifiedForYear } from '@/lib/calculations/utils/withdrawals';
import { applyHeldBackIraRmd, computeHeldBackRmdSchedule, applyHeldBackResidualToStrategy } from '@/lib/calculations/utils/held-back-ira';
import { withAumPullMagi } from '@/lib/calculations/utils/aum-magi';
import { aumSliceGoesToTaxableBrokerage } from '@/lib/calculations/utils/aum-destination';
import { resolveQlacSides, applyQlacToResult, isQlacActive, finalQlacDeathBenefit } from '@/lib/calculations/utils/qlac';
import { computeStandardSummaryMetrics } from '@/lib/calculations/engine';
import { computeGrowthSummaryMetrics } from '@/lib/calculations/growth-engine';
import { computeGISummaryMetrics, recomputeGIComparison } from '@/lib/calculations/guaranteed-income/engine';
import type { Client } from '@/lib/types/client';
import type { ProjectionInsert, ProjectionResponse } from '@/lib/types/projection';
import type { SimulationResult, YearlyResult } from '@/lib/calculations';
import type { GIMetrics } from '@/lib/calculations/guaranteed-income/types';
import { isGuaranteedIncomeProduct, isGrowthProduct, type FormulaType } from '@/lib/config/products';
import { checkUsageLimit, incrementUsage } from '@/lib/usage';
import { getClientCustomProduct } from '@/lib/products/repository';
import { fundConvTaxFromIraIfShort } from '@/lib/calculations/utils/tax-funding';
import { getVisibleUserIds } from '@/lib/auth/visibleUserIds';
import { withExactBirthDates } from '@/lib/calculations/utils/age';
import { withResolvedStateTaxRate } from '@/lib/calculations/utils/state-rate';
import type { CustomProductRow } from '@/lib/products/types';
import crypto from 'crypto';

// Increment this when product configurations change (payout tables, roll-up rates, etc.)
// This ensures cached projections are invalidated when we update product data
const PRODUCT_CONFIG_VERSION = 94; // v94: (1) the 10% early-withdrawal penalty on conversion tax pulled from the IRA under 60 is now DEBITED (from the IRA, then taxable, then Roth) in growth-formula.ts + formula.ts + the GI engine (which took it only from a $0-clamped taxable account) — it was added to totalTax but taken from no balance, so wealth/legacy ignored it (Karen Gervasoni: -$4.6K). (1b) baseline net/after-tax IRA withdrawal targets under 59.5 gross up for the 10% penalty too (netted ~11% short before; no current client affected). (1c) GI: the client's EXISTING Roth stays outside the annuity on both sides — the strategy used to buy the annuity with it (bonus + roll-up) while the baseline dropped it to $0; 7/27 GI clients move, 5 flip (Joseph Sass, Larry Smith, Roy Spruyt, Daniel Rick). (1d) GI IRMAA: outside the income phase each side pays the IRMAA its IRA money causes (with minus without IRA MAGI) — the strategy paid ALL IRMAA in conversion years and none of the 2-yr lookback after, the baseline paid none of its RMD-driven IRMAA; 10/27 move, none flip. The last conversion year's unfunded penalty now comes from the Roth. After purchase, IRA-caused IRMAA the taxable account can't cover comes out of the annuity (pro-rata benefit-base reduction); 7 more move, none flip. (1e) GI strategy no longer also charges a voluntary IRA withdrawal's 10% penalty to the taxable account (it's inside the spent withdrawal, as on the baseline); no current client affected. (1f) GI income phase: each side's brokerage pays only the tax its GI/IRA causes (baseline: Tax(with GI) − Tax(without)); pension/SS tax is paid from that income like every other phase. Full-year tax used to come out of the brokerage on both sides (negative balances with outside income) and was netted from the baseline's after-tax GI (Joseph Sass baseline net income $131,797 -> $211,869/yr). Strategy-minus-baseline gap unchanged. (2) a blank state_tax_rate resolves to the form's default rate (utils/state-rate.ts) before any engine runs — the growth strategy used the flat top rate but the baseline used progressive brackets (CA/NY/NJ), and QLAC/held-back used 0% (Karen: +7.7% -> +13.5%). David Abreu ticket 41c31c91, Dec 2026. Previous: v93: after-tax IRA basis (Form 8606, clients.ira_basis). Every IRA dollar out — conversion, RMD, withdrawal, tax from the IRA — is tax-free pro-rata (remaining basis ÷ year-end value + distributions, utils/ira-basis.ts) on both sides; bracket/IRMAA-fill conversions gross up to the larger amount the same taxable room allows. Basis 0/null is byte-identical. GI engine and AUM-slice pulls don't apply basis yet. Jim Ray / Mike Martin ticket, Nov 2026. Previous: v92 v92 (growth engine): (0) irmaa_threshold full/fixed with tax from the IRA now use the self-consistent solver too, with the IRMAA ceiling applied to the WHOLE distribution (conversion + tax pull) — the legacy path left $70K-$140K/yr of tax unpaid on large cases (HOWARD +$2.97M -> +$1.30M, Roselio Guinto ~-$1.1M) and let the tax pull push MAGI past the target tier (Chris Cavanna paid 6 yrs of IRMAA on a 'standard' target); 28 clients move, all down, none flips. (1) the strict 'all_distributions' penalty-free cap now uses the self-consistent tax solver for full/fixed conversions with tax from the IRA — the legacy solver taxed the conversion alone, so the tax on the pull that funds the tax was booked but never paid (and the cap was overshot by ~0.1%); (2) the final partial_amount year re-solves its tax on the trimmed conversion instead of scaling it, which over-pulled tax that then vanished; (3) fee_duration 'lifetime'/year-count honored (Revol One BonusRev Max). 24 of 1,244 growth clients move; one flips (John Schmidt, MN, SS-torpedo conversions now honestly funded). Previous: v91: growth rows carry premiumBonusApplied + anniversaryBonusApplied (Product Bonus split by source, for the new Premium Bonus / Anniversary Bonus columns — Byron Justice / navfis ticket, Nov 2026). Display-only; no balance changes. Previous: v90: widow's penalty is now IN the projection (Roth engines: shared baseline, growth, legacy formula). With Widow Analysis on for an MFJ client, both sides file Single from the first-death year (utils/widow.ts — same year the Widow card uses): single brackets + standard deduction, no spouse age in the deduction, Single IRMAA thresholds from 2 years later (lookback return), and one Social Security check (the larger) instead of two. Previously the headline stayed married-joint all the way and the widow card was illustration only, understating the cost of leaving money in the IRA. Rows now carry filingStatus; display helpers re-price with it. GI engine unchanged. Previous: v89: same fix in the guaranteed-income engine's do-nothing baseline (legacy-mode RMD routing) — 'cash' froze the whole brokerage there too. Previous: v88 (all three Roth engines): the client's taxable brokerage now grows at the comparison rate under EVERY rmd_treatment. Growth was gated on 'reinvested', so 'cash' and 'spent' froze the existing brokerage at 0% on both sides — conversion tax paid from it cost no lost growth, inflating strategies (Mike Owens / Vince Haggard, Nov 2026: +$1.44M vs +$150K). 'cash' now tracks idle RMD cash separately (utils/taxable-cash.ts); only that earns nothing. 'reinvested' is unchanged. Previous: v87 (growth engine + shared baseline): two opposite comparison biases fixed together (Barbara M-B / Jim Billington audit, Nov 2026). (1) IRMAA caused by IRA activity (conversions, RMDs, AUM pulls — the surcharge above what other income + SS alone would trigger) is now DEDUCTED from wealth on both sides (paid from that year's after-tax RMD cash, then the brokerage, then the Roth; never the annuity); previously it was displayed but never paid, so conversion-driven IRMAA was free. (2) Forced RMDs on the do-nothing side now pay their MARGINAL fed+state tax instead of a pro-rata average-rate share, matching how the strategy prices conversions. (1) lowers strategies, (2) lowers baselines. Previous: v86: when "pay taxes from taxable" can't cover the conversion tax, the projection now records the Taxable Account Balance that WOULD (blueprint_years[0].taxableBalanceNeeded) so the yellow notice can state the amount (Jorge Tola, Oct 2026). Numbers unchanged. Previous: v85 (penalty-free cap, growth engine): TWO fixes under respect_penalty_free_limit + 'tax_only' + tax paid from the IRA (Dana Gibson / Chau Tran, ticket 9194bf6f). (A) The allowance was penalty_free_percent x the UNCONVERTED balance only; the converted Roth stays in the contract (it keeps the anniversary bonus and pays the rider fee on total AV), so the allowance is now pct x (BOY unconverted + BOY in-annuity Roth, rothMirrorBalance — excludes an outside Roth IRA and the AUM sleeve). The old base shrank as money converted (Chau: 11 years -> 3). 'all_distributions' keeps the unconverted base (that scope treats the conversion as leaving the contract). (B) full_conversion / fixed_amount priced the tax on the conversion alone under the cap; the IRA pull that pays the tax is itself taxable, so totalTax exceeded what was withdrawn and the difference was never paid (Chau Full: owed $154,782, paid $111,000). They now use their self-consistent solvers under the cap and shrink the total distribution until its tax fits the allowance; the residual sweep is skipped in cap-limited years. Not changed: full/fixed + irmaa_threshold (legacy path, Chris Cavanna coupling) and the standard engine (no cap-on clients). Previous: v84 (married filing separately): the filing-status dropdown offers Married Filing Separately again (dropped from the January form rebuild though the engine always supported it), and getStandardDeduction no longer adds the SPOUSE's age-65 additional amount on a separate return — that is only claimable when the spouse has no income and files no return. Only MFS clients with a spouse_age >= 65 change (deduction drops $1,650). Previous: v83 (AUM destination: Roth conversion vs taxable brokerage): `aum_allocation_percent` only ever meant one thing — pull the slice OUT of the IRA at ordinary rates into a TAXABLE brokerage, converting nothing, so at 100% the report read "No Roth conversion this scenario". That is not what an advisor saying "move it to AUM" means: they mean the money IS Roth converted and the advisory account is simply where it's managed instead of an annuity. New `aum_destination` ('taxable' | 'roth'; null reads as taxable, so every existing client is untouched). Under 'roth' the IRA is NOT split — the whole balance runs through the normal bracket- and IRMAA-aware conversion engine — and the allocation becomes the share of each conversion landing in a MANAGED Roth sleeve growing at `aum_growth_rate`, the rest at the annuity/Roth rate. No second engine, and no external MAGI schedule (the conversion is already in MAGI; attaching one would double-charge the IRMAA cap). Same ordinary tax at transfer either way, but the Roth has no dividend/turnover drag and no RMDs: on a $2M IRA to 95 with a 1% fee on both sides the Roth destination produced $7,884,945 of net legacy vs $6,805,079 for the brokerage — $1,079,866 more, and the heirs receive a Roth. Coherence check locked in the audit suite: 100% managed at the annuity rate is byte-identical to no allocation at all, because "all of it managed at the same rate" IS "convert it all". GI products ignore the destination (that engine has no sleeve) and the client form hides the option for them. Previous: v82 (advisory fee on managed assets): a new fee, decoupled from aum_allocation_percent, charged on the ACCOUNT BALANCES (Traditional + Roth + taxable) rather than on the AUM carve-out bucket. aum_allocation_percent conflated "what I bill on" with "what stays unconverted" — at 100% nothing converted — so an advisor whose pitch is "convert the whole IRA to a Roth and I keep managing it" could not model it at all, and the only carve-out available routes money into a TAXABLE brokerage that is economically dominated by converting (same ordinary tax in, then a fee + dividend + turnover drag forever). advisory_fee_in_baseline DEFAULTS TO TRUE so the do-nothing baseline pays the same fee: the same dollars would have been managed either way, and charging the strategy alone invents a ~1%/yr penalty the baseline never pays (measured at 1% on a $2M IRA to 95, the asymmetry was worth $2.8M of phantom advantage). No tax effect — advisory fees aren't deductible post-TCJA and a fee paid from an IRA out of its own assets isn't a distribution — so income, MAGI, IRMAA and bracket math are untouched; only balances (and therefore next year's RMD base) move. Growth + standard engines and the shared baseline; the guaranteed-income engine carries its own baseline and is excluded on BOTH sides so it stays symmetric. Fee 0/null is byte-identical for every existing client, so this bump only recomputes cached projections, it does not change any of them. Previous: v81 (AUM pulls count toward the IRMAA cap + lookback; capital-gains income): (A) With aum_allocation_percent > 0 the AUM bucket's IRA pulls were taxable MAGI the Roth-side engine never saw — the IRMAA cap sized conversions without them and the 2-year lookback never charged the surcharge, so the report showed MAGI over the selected tier with tier 0 (Joshua Williamson / Tammy Eck, ticket 58eb5e9d). The pull schedule is now pre-computed and attached as external_magi_income_by_year on the strategy side; the engines add it to the IRMAA headroom and lookback. AUM-side tax is unchanged (bracket stacking across engines remains a known limitation). Affects the 21 AUM-split scenarios; conversions shrink only where the cap now binds. (B) Income rows typed Capital Gains (and the new Qualified Dividends) were taxed as ordinary income; they are now excluded from ordinary income, taxed at the flat ltcg_rate, and counted toward MAGI + SS provisional income (growth/standard/baseline engines; GI still taxes them as ordinary). 'Dividends & Interest' rows are unchanged. Previous: v80 (2026 federal brackets corrected + IRMAA gross-up exclusion removed): TWO changes, both raise conversions. (A) lib/data/federal-brackets-2026.ts held ESTIMATED brackets ("~3% inflation from a 2024 base") that were never replaced once the IRS published Rev. Proc. 2025-32. The MFJ 12% ceiling read $96,950 instead of $100,800 (single 12%: $48,475 vs $50,400; 22%: $103,350 vs $105,700), so EVERY bracket-filling conversion was sized ~4% short and every tax figure was computed on stale law. All four filing statuses replaced with published 2026 figures; the age-65 additional standard deduction corrected ($2,000→$2,050 single, $1,600→$1,650 per married spouse). Wider real brackets ⇒ more conversion room, slightly less tax, higher ending wealth. Affects every client. (B) The irmaa_threshold constraint was excluded from the self-consistent gross-up gate in formula.ts/growth-formula.ts, routing those clients down the legacy path that sizes conversion + the FULL tax to the bracket instead of funding the tax from the after-tax RMD first — the same RMD double-count the F6 fix removed elsewhere. IRMAA-constrained, tax-from-IRA clients therefore under-converted once RMDs began (Merrit Strunk / Teresa Barron, ticket 85f722c5). Verified after removal: IRMAA-binding and auto-clamp cases are byte-identical, the cap still holds on all 54 affected production clients (0 pushed to a higher tier), and only the IRMAA-not-binding case changes — it now fills the bracket exactly. Previous: v79 (QLAC + review fixes): QLAC carve-out/overlay (new inputs; off = identical); headline metrics (heir_benefit / total_tax_savings / break_even_age) recomputed on the STORED rows after the full-IRA baseline swap + AUM combine — previously described the split run's carved baseline for AUM (and now strategy-only QLAC) clients; residual sweep on the external-tax path now runs before the conversion tax is priced so the swept dollars' tax is actually debited from the taxable account; OBBA senior deduction denied to married_filing_separately (§151(d)(5)(B)(iii)). Previous: v78 (deduction isolated to strategy + MAGI gross-SS fix — Mark Nichols audit): TWO changes. (A) additional_deductions is now a STRATEGY-only benefit — the do-nothing BASELINE (baseline.ts, growth-baseline.ts, GI baseline path, and the widow survivor scenario) no longer receives it, only the standard/senior deduction; the strategy paths (formula.ts, growth-formula.ts, GI conversion path) still apply it. v58 originally applied additional_deductions to ALL scenarios including baseline, which sheltered the do-nothing side's RMD/SS tax too and muted the strategy-vs-baseline comparison (Mark Nichols "Mr. Sample Client": $475K deduction wiped baseline lifetime tax to $0 vs $361,178 without it, collapsing the strategy advantage to 6.9%). Now the baseline pays its real tax and the conversion advantage reflects the deduction's true value. Only affects clients with additional_deductions > 0; zero-deduction clients are byte-identical. (E) MAGI for IRMAA now = AGI + tax-exempt interest per SSA POMS HI 01101.010 (via the shared computeIrmaaMagi helper), instead of adding back GROSS Social Security — which overstated MAGI by the non-taxable SS portion (counting the full benefit even in years SS wasn't taxable) and inflated IRMAA tiers/surcharges and the 2-year lookback. Applied consistently to the growth STRATEGY (growth-formula.ts) AND the growth BASELINE (baseline.ts) AND the widow survivor re-price (widow-penalty.ts) — previously only the strategy was corrected, leaving the do-nothing baseline on the old gross-SS formula, which produced a phantom IRMAA "savings" from converting (baseline MAGI systematically higher than strategy for the same economics). The GI engine's per-phase MAGI sites remain on the old formula for now but are internally symmetric (both GI phases use it, so the GI comparison delta is preserved) — follow-up to route them through computeIrmaaMagi too. Affects clients whose SS is only partially taxable near an IRMAA tier boundary. Bumping so cached projections recompute. // v77 (OBBA senior bonus deduction): the $6,000/person age-65+ deduction (2025–2028, 6% MAGI phase-out, sunsets after 2028) now reduces taxable income in every tax-computing engine via computeTaxableIncomeWithSS, applied per-scenario from that scenario's AGI so the conversion optimizer correctly sees it phase out as a large conversion raises MAGI. Only the older $2k/$1.6k age-65 standard-deduction bump was modeled before, understating deductions for every senior client 2025–2028 (Tony Bails / Barbara Weirich ticket). Senior clients now pay less tax and retain more wealth; non-seniors and years outside 2025–2028 are byte-identical. Bumping so cached senior-client projections recompute (engine-output change with no client-input change). // v76 (tax credit netted off "Taxes Paid from IRA"): applyTaxCreditCarryforward now scales taxesPaidFromIRA down by the same post-credit ratio it already applies to federalTaxOnConversions/SS/OrdinaryIncome/IRAWithdrawal — so the "Tax from IRA" figure is shown NET of tax credits and reconciles with the conversion-tax / total-cost figures. Previously taxesPaidFromIRA stayed GROSS (pre-credit) while the other pages were net, so a tax credit made the pages differ by exactly the credit amount and read as an unexplained overstatement (Gerald Shaw / Joseph Klink: Page 8 $161,382 vs Page 5 $126,382, gap = the $35K credit). Display-only — balances/net worth unchanged (the credit's cash is already retained in the taxable bucket by v61); only the reported taxesPaidFromIRA per year shrinks. No-op for clients with no tax_credits. Bumping so cached projections recompute the netted figure. // v75 (break-even/"tax payback" age fix): calculateBreakEvenAge (growth-engine.ts + engine.ts) returned the FIRST year cumulative strategy tax ≤ baseline — but in pre-conversion years both sides pay identical tax, so the condition is trivially true and it reported break-even at the very START of the projection for any client whose conversions don't begin in year 1 (high early income above the bracket ceiling, or years_to_defer > 0). E.g. Bill Schlip: conversions start at 68 (wages end at 67), yet break-even reported age 62, and Story Mode fired "Tax Payback Reached" at 62. Now only reports the recovery year AFTER the strategy has actually gone behind (paid more cumulative tax from the conversion) — Bill: 62 → 93. Immediate-converter clients are unchanged (they go behind in year 1). GI break-even uses a separate net-worth crossover and is unaffected. Bumping so affected cached projections recompute break_even_age. // v74 (held-back IRA residual — tier 2, strategy side only): the income-only held-back overlay (v72) taxed the held-back IRA's RMDs in the correct brackets on both sides but banked their after-tax proceeds nowhere, making the held-back IRA a pure wash in the delta. That wash is EXACT for every component except one: the held-back RMDs are taxed at a DIFFERENT marginal rate on each side (do-nothing sits in a high bracket from its own slice RMDs; the strategy sits lower once the slice is Roth), so the strategy keeps more of each RMD after tax. Reinvested + grown, that difference is a real, non-canceling advantage of converting — and for low-outside-income clients it can be 25-100%+ of the reported delta (negligible ~10% for high-income clients like the origin case). applyHeldBackResidualToStrategy now grows two identical held-back reinvestment side-accounts (one per side, differing ONLY in the per-side RMD tax, attributed pro-rata over ordinary income exactly like baseline.ts's forcedRmdShareOfTaxable) and folds the running strategy−baseline difference into each strategy year's netWorth + taxableBalance. The held-back balance/terminal value/heir tax stay OUT of the totals (identical both sides, cancels — keeps the % denominator honest). Strategy-side only; baseline byte-identical. No-op when there's no held-back balance or rmd_treatment='spent' (spent proceeds aren't legacy). Bumping so held-back-IRA clients recompute; every other client is byte-identical. // v73 (rider fee full-term — Stephen Gillman / Jorge Tola ticket): the growth engine's 0.95%-style annual rider fee was charged ONLY on the shrinking un-converted Traditional (annuity) balance, so once a client fully converted their IRA to Roth the fee wrongly dropped to $0 for the remaining surrender years — understating fees and overstating the strategy (Stephen Gillman: fee showed 5 of 10 surrender years). A Roth conversion inside an annuity re-characterizes the money into a Roth annuity that STAYS in the contract and keeps paying the rider fee, so the fee now applies to the full in-annuity account value (Traditional + the converted Roth-annuity mirror, excluding any pre-existing EXTERNAL Roth) for the full surrender period, deducted from the Traditional side first then the Roth mirror once Traditional is exhausted (growth-formula.ts Step 3c). Only affects growth clients with a rider fee > 0 (the two High-Bonus growth presets + custom products with a rider fee); zero-rider products are byte-identical. Growth golden master re-locked (totalRiderFee 18,702.97 → 239,008.23; finalNetWorth 5,749,462.68 → 5,068,924.85). Bumping so affected cached projections recompute. // v72 (held-back IRA "RMD (External)" column): new display-only `externalRmd` field written onto each baseline/blueprint year row = the RMD from the client's held-back Traditional IRA (already in taxable income; does NOT touch rmdAmount or any math). Surfaced as an optional "RMD (External)" year-by-year column. Bumping so held-back-IRA clients' cached projections recompute and populate the field; every other client is byte-identical (no held-back balance ⇒ field absent, no-op). // v71 (IRMAA 2026 brackets corrected — Lori Avant ticket): the IRMAA surcharge tiers were labeled "2026 Estimated" but matched ~2024 values. Corrected to actual CMS 2026 figures (standard Part B $202.90/mo; surcharge = tier total − standard): single thresholds $103K/$129K/$161K/$193K → $109K/$137K/$171K/$205K (joint 2×); annual single surcharges $840/$2,100/$3,360/$4,620/$5,040 → $974.40/$2,434.80/$3,895.20/$5,355.60/$5,844. Also refactored calculateIRMAA's tier-INDEX to derive from threshold position instead of reverse-engineering from the surcharge dollar amount (fragile; mislabeled joint filers whose surcharge is 2× single). Affects every client with MAGI above the standard threshold (tiers now trigger ~$6-12K later, surcharges ~15% higher) and target-IRMAA-tier conversion sizing. Standard Part B premium is NOT modeled (only the surcharge), so sub-threshold clients are unchanged. Bumping so cached projections recompute. // v70 (GI-engine rework, audit F15/F16/F17 — STRATEGY side only, baseline byte-identical): F15 — the GI strategy's Roth-conversion tax was a FLAT conversionBracket% + state%, which is wrong in both directions (a conversion that blows past the assumed bracket is UNDER-taxed; one that sits below it is OVER-taxed) and that wrong amount is DEDUCTED from the balance (from the IRA on the gross-up path, or the taxable account otherwise) — so every GI conversion client's net worth was off. Now computed progressively as the marginal tax stacked on the year's forced ordinary income + SS (tax_with − tax_without, SS-torpedo aware), mirroring the baseline's own RMD tax; the from-IRA gross-up is solved self-consistently by iteration. F16 — the strategy income phase reported federalTax/stateTax = 0 (GI is tax-free Roth) but IGNORED the client's still-taxable pension + Social Security, understating the strategy's real tax and inflating the tax-savings headline; now taxes that background income (GI excluded) as a full bill like the baseline income phase. F17 (P0) — the strategy's tax-FREE Roth annuity (its account value mapped into traditionalBalance for chart compatibility) was heir-taxed at the heir rate by calculateHeirBenefit + the GI report dashboard + the dashboard "Legacy Protected" tile, erasing the GI Roth legacy advantage; now the strategy annuity is recognized as tax-free to heirs (baseline traditional annuity still taxed). Validated: full audit suite 0 invariant breaches (5.2M stress checks); an independent progressive recompute (gi-tax-recompute.test.ts) ties the new conversion + income tax AND the heir benefit to the dollar on SS/pension/legacy clients; GI golden master re-locked. Engine-output change ⇒ cached GI projections must recompute. // v69 (audit batch): F6 — optimized/partial conversions paying tax FROM the IRA now fill the target bracket once RMDs start (previously reserved bracket room for conversion tax the RMD already funds, under-converting ~$0.5M lifetime for a typical from-IRA client). Mirror fix in formula.ts + growth-formula.ts (gate on useSelfConsistent, credit afterTaxForcedRmd). F7 — widow-penalty.ts now inflation-indexes the standard deduction to the projection year (was frozen at 2026 while brackets inflated, overstating the widow penalty in future post-death years). Engine-output changes ⇒ cached projections must recompute. (Display-only fixes in the same batch — heir-rate hardcodes F1/F9, AGI/taxable-SS F2/F2-GI, story conversion-tax F10, IRMAA tier label F12, formatter hardening F11 — re-render from existing data and need no recompute, but ride along on this bump.) // v68: sum ALL non-SSI income streams for a year instead of taking only the first. getNonSSIIncomeForYear/getTaxExemptIncomeForYear used `.find(e => e.year === year)`, which returned only the FIRST income row for a year and silently dropped every other stream of a DIFFERENT type in that same year. The income table deliberately stores pension + rental + annuity (etc.) as separate same-year rows (see income-table.tsx — filling one type keeps the others), so a multi-stream client had income undercounted in EVERY engine (baseline, formula, growth-formula, GI, marginal-tax helpers, PDF). The optimizer then over-converted into phantom bracket room (Mike Catone / Guillermo Silesky ticket: pension $24,612 counted but rental $13,056 + annuity $12,960 dropped → ~$95K/yr income seen as $24,612, so the bracket-filling conversion ran ~$26K/yr too high; year-1 conversion $123,376 → $97,360 after fix, lands the SAME 24%-ceiling-filling taxable income). Fix in utils/income.ts: filter+reduce all matching rows. Only affects clients with 2+ income rows in the same year; single-row-per-year and flat-field clients are byte-identical (sum of one = that one). Bumping so cached projections recompute. // v67: fix a v66 display regression — the self-consistent full/fixed from-IRA solver set federalTax/stateTax = tax on the FULL distribution (conversion + gross-up extra pull). That's correct for the WITHHOLDING (taxesPaidFromIRA), but it leaked into the conversion-attribution display: federalTaxOnConversions/stateTaxOnConversions were overstated (became equal to the total IRA-withdrawal tax), which squeezed federalTaxOnOrdinaryIncome/federalTaxOnSS (and the state equivalents) to ~$0, and overstated the PDF "conversion cost" headline + dashboard blueConversionTax (both read federalTaxOnConversions). Fix: recompute the conversion-ONLY tax (convTaxAt(conversionAmount)) purely for the display attribution while leaving the withholding/conversion sizing untouched — so the gross-up dollars' tax correctly lands in the ordinary-income split. Applied in growth-formula.ts + formula.ts. Display-only: ZERO change to any balance, conversion amount, withholding, or net worth (verified: 538 growth clients, 0 balance changes, 82 attribution-display corrections); James Cunningham federalTaxOnConversions $379,458→$226,165, federalTaxOnOrdinaryIncome ~$0→$55,809, taxesPaidFromIRA unchanged $414,305. Bumping so cached projections refresh the corrected tax-breakdown columns. // v66: self-consistent conversion-tax gross-up for full_conversion + fixed_amount when tax is paid from the IRA (no carrier cap, non-irmaa_threshold). The "empty the IRA"/fixed solvers used to size the tax pull on the CONVERSION alone (conv + tax(conv) = IRA), but the dollars pulled to pay the tax are themselves a taxable distribution — so the true tax is on the FULL distribution. Result: the engine over-converted and under-pulled tax (James Cunningham, full conversion, PA: owed $415,930 but pulled $295,803; conversion was $814,264 when it should be ~$695,695). Now: full_conversion sizes tax = convTaxAt(full IRA), conversion = IRA − extraPull; fixed_amount solves the coupled fixed point tax = convTaxAt(X + extraPull). Both fund the tax from the after-tax RMD first (extraPull = max(0, tax − afterTaxRMD)), so RMD-covered years are unchanged. Applied identically in growth-formula.ts + formula.ts (cross-engine parity verified). Scope guard: external-tax, optimized/partial (planner), penalty-free-cap, all-distributions outflow-cap, and irmaa_threshold paths are byte-identical (validated: in-scope max funding gap $2 rounding; from_taxable + optimized controls IDENTICAL; 558 formula + 538 growth clients no negatives; symmetry $0). KNOWN pre-existing (NOT fixed here, separate follow-up): optimized planner under-funds up to ~$20K (likely SS-torpedo), and the penalty-free-cap/irmaa_threshold paths under-fund — left on legacy. Bumping so from_ira full/fixed projections recompute. // v65: anniversary bonus now FOLLOWS the Roth conversion for EquiTrust (phased-bonus-growth preset). EquiTrust MarketEdge Bonus does a "Partial Tax Conversion" into a mirrored Roth annuity with the same effective date / credited rates, so the 4% anniversary Accumulation Value bonus keeps crediting on converted money (verified vs EquiTrust PTC FAQ — the "no bonuses on the converted amount" line refers to NEW premium bonus/commissions, not the recurring AV bonus). Pre-fix the engine treated the Roth as a plain Roth IRA and dropped the bonus the moment money converted, understating the strategy and perversely penalizing early conversion (Kwanza Ellis ticket). Fix (growth-formula.ts): track the converted (mirror) Roth balance separately from any pre-existing external Roth IRA and credit the anniversary bonus on the mirror only, during bonus years; surfaced in productBonusApplied + rothGrowth. Gated per-product via anniversaryBonusFollowsConversion (TRUE only for phased-bonus-growth; every other product byte-identical — bonus=0 path). Bumping so EquiTrust projections recompute. // v64: RMD now funds the conversion tax when tax is paid from the IRA (Kwanza Ellis ticket). Pre-fix, in an RMD year with tax_payment_source='from_ira', the engine pulled the conversion tax as a SEPARATE distribution stacked on top of the FULL RMD — and re-recognized that pull as additional income (tax-on-tax) — so a $30K RMD + $100K conversion + $18.5K tax distributed $148.5K instead of the correct $130K. The IRS counts any IRA distribution (including dollars withheld for tax) toward the RMD, so the conversion tax should be withheld FROM the after-tax RMD first and only the shortfall pulled extra. Fix (growth-formula.ts + formula.ts): extraPullForTax = max(0, conversionTaxFromIRA − afterTaxForcedRmd); the IRA depletion, gross income, totalIRAWithdrawal, and the reinvested-RMD taxable inflow all use the extra pull instead of the full conversion tax (the reinvested inflow is reduced by the tax withheld from the RMD so cash isn't double-counted). taxesPaidFromIRA still displays the full conversion tax (it IS paid with IRA dollars, just out of the RMD). Guarded so ONLY from_ira + RMD + conversion years change — pre-RMD-age, from_taxable, no-RMD, and voluntary-covers-RMD cases are byte-identical (verified via git-stash pre/post diff: from_taxable + pre-RMD controls IDENTICAL; Peter Crane age-74 totalIRAwd $174,225→$146,937, fed tax $58,681→$49,949, legacy $3.65M→$4.03M). v64 ALSO bundles three audit-driven fixes from the same batch: (a) formula.ts marginal conversion tax now seeds its solver with the RMD-inclusive income base (otherIncome+RMD) so the conversion is taxed in the correct (higher) brackets stacked on the RMD — pre-fix it taxed the conversion as if it were the only income, understating from_ira+RMD conversion tax (~$5.6K/yr on a $738K/age-75 case) and overstating legacy ~$64K; now byte-matches growth-formula. (b) GI STRATEGY conversion phase now recognizes RMDs for 73+ clients: the RMD is distributed (NOT converted — IRS prohibits converting an RMD), taxed marginally, after-tax routed to taxable per rmd_treatment, with the same RMD-funds-conversion-tax logic; 13/20 GI clients byte-identical, 7 (converting through 73+) change small amounts on the strategy side only. (c) the GI do-nothing BASELINE's pre-income RMD recognition for normal income mode is DEFERRED (still gated on gi_legacy_mode) pending carrier-illustration validation — the deferral-phase RMD's benefit-base draw-down swings real client legacy by six figures. Bumping so cached projections recompute. // v63: "increasing" LPA payout can now track the assumed crediting rate (0% floor) instead of a flat preset rate. New per-product `increasing_income_basis` ('credited_rate' | 'fixed', default 'fixed'); engine's increasing-income step-up uses getEffectiveIncreasingIncomeRate(productId, customProduct, rateOfReturn) at both income sites. Opt-in for Allianz 222 + Athene Agility (their increasing LPA tracks credited interest per the carrier illustration; the old flat ~2% understated it). All other products default 'fixed' → byte-identical. Only affects clients with payout_option='increasing' on an opted-in product. Bumping so those recompute. // v62: GI legacy-baseline 'cash' RMD treatment now ACCUMULATES the after-tax RMD (flat, no growth) instead of dropping it. The GI engine's legacy-mode baseline RMD handling (added for gi_legacy_mode, in guaranteed-income/engine.ts — which the v55 fix never touched) gated `rmdToTaxable` on `=== 'reinvested'`, so a 'cash' client's after-tax RMDs vanished from taxableBalance/netWorth entirely, understating the do-nothing legacy and overstating the Roth "additional legacy" (Homer @ 'cash': baselineLegacy $670K / +$4.33M wrong → $2.52M / +$2.48M correct, the $1.85M after-tax RMD total accumulating flat). 'reinvested' (grows) and 'spent' (consumed) unchanged. Bumping so cached GI-legacy projections recompute. // v61: new `tax_credits` field — advisor-entered tax CREDITS (e.g. a $300K disaster-relief carryover). Unlike additional_deductions (which reduces taxable income), a credit offsets tax OWED dollar-for-dollar. Modeled as a CARRYFORWARD POOL drawn against each year's FEDERAL income tax (not state, not IRMAA, not the early-withdrawal penalty; does NOT change taxable income / bracket / IRMAA tier — that's what makes it a credit, not a deduction), floored at $0, carrying forward until exhausted. Threaded through ALL tax-computing engines (baseline, formula, growth-formula, GI conversion phase, widow); growth-baseline has no tax so it's exempt. Both baseline and strategy get the FULL pool independently — the strategy extracts more value because it front-loads the credit against large conversion taxes before the pool is wasted (Gerald Shaw / Joseph Klink ticket: $300K Hurricane carryover credits, previously mis-modeled as a recurring $100K/yr deduction). Credit savings are retained as cash in the taxable bucket. Default null = $0 (no behavior change for existing clients — every engine guards on a positive pool, so zero-credit clients hit byte-identical code paths). Bumping so existing cached projections recompute. // v60: RMD start-age correctness (Lori Avant ticket). (1) Fixed the DOB timezone bug — `new Date(dob).getFullYear()` parses ISO dates as UTC midnight and returned the year minus one in US timezones (e.g. auto-derived "1960-01-01" → 1959), which flipped a born-1960 client's RMD start from 75 to 73 in the growth engine (DOB-first) while baseline (age-first) said 75. Now uses the string-parsing getBirthYear() in baseline/formula/growth-formula/widow. (2) Display surfaces (Story Mode card + narrative, growth report dashboard ×3, PDF blurb) no longer hardcode age 73 — they use getClientRMDStartAge(client) so 1960+ clients correctly show 75. Engine RMD AMOUNTS were already correct for age-based clients; this fixes the born-exactly-1960 edge + all the "RMDs start at 73" display copy. Bumping so cached projections recompute. // v59: penalty-free TAX cap (tax_only scope + tax paid from IRA) now SIZES THE CONVERSION DOWN so the IRA-paid conversion tax fits the carrier allowance, instead of keeping the bracket-filling conversion and routing the tax overflow to external funds the client doesn't have. Pre-fix, a from_ira + tax_only client converting to a high bracket showed a huge conversion + large "taxesPaidExternally" (e.g. Jim Nelson: $1.5M conv, $246K from IRA + $626K external) — silently violating "limit conversion so tax ≤ 10%" and assuming outside cash a from_ira client lacks (Joshua Williamson ticket). Now the conversion is reduced so taxesPaidFromIRA ≤ taxCap and taxesPaidExternally = 0. Applied in growth-formula.ts + formula.ts (optimized/partial planner path only; full/fixed already solved the split). Only affects respect_penalty_free_limit + tax_only + from_ira + in-surrender clients where the bracket tax exceeded the cap; from_taxable, all_distributions, cap-off, and full/fixed paths unchanged. Bumping so cached projections recompute. // v58: new `additional_deductions` field — advisor-entered deductions beyond the standard deduction (charitable/itemized, NOLs, leveraged-deduction programs), in cents. Added on top of the standard deduction via getEffectiveDeduction() in ALL tax-computing scenarios (baseline, formula, growth-formula, growth-baseline, guaranteed-income, widow), so a Roth conversion shielded by the deduction shows lower/zero tax. Because each scenario stores the effective deduction onto YearlyResult.standardDeduction, the marginal "Tax on Conversion" and PDF read it back automatically. Default null = $0 (no behavior change for existing clients). Mark Nichols ticket — advisors with charitable/leveraged-deduction strategies could not model deduction-shielded conversions (engine previously used the standard deduction only). Bumping so existing cached projections recompute. // v57: conversion-tax funding fallback. When tax_payment_source='from_taxable' but the client has NO taxable account ($0), the conversion tax now funds from the IRA instead of being silently clamped to $0 (the taxableBalance floor). Pre-fix, ~160 of 197 converting from_taxable clients (mostly the DEFAULT from_taxable + $0 taxable) had their conversion tax vanish — making conversions look tax-free and the bracket ceiling irrelevant to lifetime wealth (John Peterson: 22%/24%/35% all gave an identical $8.95M; post-fix $6.82M/$6.56M/$5.59M). Applied identically in formula.ts, growth-formula.ts, guaranteed-income/engine.ts via `payTaxFromIRA ||= taxable_accounts<=0`. Clients WITH a real taxable balance, and explicit from_ira clients, are unchanged. Residual non-conversion (SS/income) tax still floors at $0 (Jorge V. v53 behavior preserved). Bumping so existing cached projections recompute. // v56: floor the traditional IRA at $0 after conversion + tax in growth-formula.ts. In the depletion year, the fixed_amount/full_conversion tax solvers could size conversion + tax-from-IRA a few dollars above the remaining balance (an iterative-solver rounding residual); iraAfterConversion went slightly negative and the interest step compounded it into a visibly negative "traditional IRA" in later years (Kwanza E. ticket — negatives across multiple fixed-amount, tax-from-IRA scenarios). Bumping the cache version so EXISTING cached projections recompute with the floor (the v55 fix shipped without a bump, so stale negative projections kept serving). Affects only scenarios that fully deplete the IRA via a fixed/full conversion with taxes paid from the IRA; healthy balances unchanged. // v55: "Option B" taxable-account cash-flow fix across ALL THREE engines (baseline, formula, growth-formula), plus a spouse-deduction consistency fix. (1) reinvested/cash RMD treatment now ACCUMULATES the after-tax RMD in the taxable brokerage instead of pinning it at $0. Root cause: each engine deducted the FULL non-RMD/non-conversion tax (tax on SS / non-SSI income) from the brokerage every year; for clients with outside income that tax exceeded the after-tax RMD, drove the balance negative, and the $0-clamp hid it — so reinvested RMDs never accumulated (Marc Kraus, ticket 2a95f2e9). Fix: outside income funds its OWN tax; only the forced RMD's own attributable tax (pro-rated identically to baseline) and externally-paid conversion tax reduce the brokerage; the reinvested-RMD side account grows at the baseline comparison rate. Verified via symmetry harness: a zero-conversion / no-bonus strategy now equals baseline to the dollar on both formula and growth-formula sides; full-conversion strategies (no residual RMDs) are unchanged. (2) baseline.ts + formula.ts now derive the spouse's age-65 senior standard deduction from spouse_age (age-based, falling back to spouse_dob) instead of spouse_dob ONLY — previously age-based married clients (most of them) silently lost the spouse senior deduction in baseline/formula while growth-formula included it, overstating baseline tax and the strategy's apparent advantage. Affects any reinvested/cash client with outside income, and any age-based MFJ client. // v54: New "Total Fed Tax on IRA Withdrawal" YearlyResult field surfaces a single number representing the marginal federal tax cost of the year's full IRA distribution (conversion + gross-up + RMD + voluntary withdrawals), computed as Tax(year-with-distribution) − Tax(year-without-distribution). Pre-fix the only equivalent was summing two display columns ("Fed Tax (Conversions)" + the gross-up portion lumped into "Fed Tax (Ordinary)"), which advisors found confusing — Robert R. ticket a1639792 ("calculated federal tax is only 32.6% on the 120K conversion … if I base the federal tax on the $166,724 then the tax should be 53,351"). The new column is now the answer to that question. Affects display only; no engine math changes — just a new computed field per year. // v53: taxableBalance clamped at $0 in all engines (growth-formula, baseline, formula, guaranteed-income). Pre-fix, once the qualified buckets and the taxable account drained, residual non-conversion tax (on SS / non_ssi_income / etc.) kept driving taxableBalance into the negatives every year — which made the chart legacy line dive deep into negative territory and produced "$0 to heirs" reports for clients with significant external income (Jorge V., ticket 809a5774). The clamp says "if the portfolio has nothing left to fund the residual tax, the client paid it from their living-expense income — the portfolio just stays at zero." Affects: any client where both qualified buckets deplete before end_age while SS / non_ssi_income / pension is still flowing. TODO: a proper fix (option B — credit external income against tax bills before deducting from taxable) would be more accurate but is a bigger rewrite; revisit if the simpler clamp produces a confusing edge case.

function generateInputHash(client: Client, customProduct?: CustomProductRow | null): string {
  const relevantFields = {
    // Config version - bump this when product configs change
    _configVersion: PRODUCT_CONFIG_VERSION,
    // Custom product config — must be in the hash so editing the product
    // invalidates cached projections that used it. We hash the FULL config
    // payload + updated_at so any edit produces a new hash.
    custom_product_id: client.custom_product_id ?? null,
    custom_product_config: customProduct?.config ?? null,
    custom_product_engine_preset: customProduct?.engine_preset ?? null,
    custom_product_updated_at: customProduct?.updated_at ?? null,
    // New Formula fields
    age: client.age,
    qualified_account_value: client.qualified_account_value,
    carrier_name: client.carrier_name,
    product_name: client.product_name,
    bonus_percent: client.bonus_percent,
    rate_of_return: client.rate_of_return,
    anniversary_bonus_percent: client.anniversary_bonus_percent,
    anniversary_bonus_years: client.anniversary_bonus_years,
    constraint_type: client.constraint_type,
    // CRITICAL: include target_irmaa_tier so the advisor changing the IRMAA
    // ceiling tier invalidates the cached projection. Without this, the cache
    // hits on a stale projection and the advisor sees no change after picking
    // a different target tier. Same staleness class of bug as penalty_free_scope.
    target_irmaa_tier: client.target_irmaa_tier,
    tax_rate: client.tax_rate,
    max_tax_rate: client.max_tax_rate,
    ssi_payout_age: client.ssi_payout_age,
    ssi_annual_amount: client.ssi_annual_amount,
    spouse_age: client.spouse_age,
    spouse_ssi_payout_age: client.spouse_ssi_payout_age,
    spouse_ssi_annual_amount: client.spouse_ssi_annual_amount,
    non_ssi_income: client.non_ssi_income,
    withdrawals: client.withdrawals,
    conversion_type: client.conversion_type,
    fixed_conversion_amount: client.fixed_conversion_amount,
    target_partial_amount: client.target_partial_amount,
    respect_penalty_free_limit: client.respect_penalty_free_limit,
    // CRITICAL: include penalty_free_scope so toggling between 'tax_only'
    // and 'all_distributions' invalidates the cached projection. Without
    // this, the cache hits on the old projection and the advisor sees no
    // change in lifetime wealth after switching the scope.
    penalty_free_scope: client.penalty_free_scope,
    protect_initial_premium: client.protect_initial_premium,
    withdrawal_type: client.withdrawal_type,
    surrender_years: client.surrender_years,
    surrender_schedule: client.surrender_schedule,
    penalty_free_percent: client.penalty_free_percent,
    baseline_comparison_rate: client.baseline_comparison_rate,
    post_contract_rate: client.post_contract_rate,
    years_to_defer_conversion: client.years_to_defer_conversion,
    heir_tax_rate: client.heir_tax_rate,
    rmd_treatment: client.rmd_treatment,
    // Toggling this flag changes whether the engine computes RMDs at all
    // — must be in the cache hash or flipping it shows stale projections.
    rmds_handled_externally: client.rmds_handled_externally,
    held_back_ira_balance: client.held_back_ira_balance ?? null,
    held_back_ira_growth_rate: client.held_back_ira_growth_rate ?? null,
    // QLAC — every field changes the carve-out / payout schedule / overlay.
    qlac_premium: client.qlac_premium ?? null,
    qlac_income_start_age: client.qlac_income_start_age ?? null,
    qlac_annual_income: client.qlac_annual_income ?? null,
    qlac_death_benefit: client.qlac_death_benefit ?? null,
    qlac_in_baseline: client.qlac_in_baseline ?? null,
    // widow_death_age is read by widow-penalty analysis to determine the
    // first-death year. Missing from the hash meant advisors editing the
    // "First-Death Age" field saw no change in their projection because
    // the cache hit on the old result. Same staleness class of bug as the
    // penalty_free_scope one.
    widow_death_age: client.widow_death_age,
    // Previously missing — caused stale cache when these fields changed
    tax_payment_source: client.tax_payment_source,
    state_tax_rate: client.state_tax_rate,
    gross_taxable_non_ssi: client.gross_taxable_non_ssi,
    tax_exempt_non_ssi: client.tax_exempt_non_ssi,
    // Must be in the hash or editing the deduction won't recompute the cached
    // projection (it feeds every engine's taxable-income calc).
    additional_deductions: client.additional_deductions,
    // Tax credits (carryforward pool, cents) — offsets federal income tax in
    // every engine. Must be hashed or editing it serves a stale projection.
    tax_credits: client.tax_credits,
    // After-tax IRA basis (Form 8606) — changes the taxable share of every
    // IRA distribution, so it must be hashed.
    ira_basis: client.ira_basis,
    // Legacy fields (kept for backwards compatibility)
    traditional_ira: client.traditional_ira,
    roth_ira: client.roth_ira,
    taxable_accounts: client.taxable_accounts,
    date_of_birth: client.date_of_birth,
    spouse_dob: client.spouse_dob,
    filing_status: client.filing_status,
    state: client.state,
    strategy: client.strategy,
    start_age: client.start_age,
    end_age: client.end_age,
    growth_rate: client.growth_rate,
    inflation_rate: client.inflation_rate,
    projection_years: client.projection_years,
    ss_self: client.ss_self,
    ss_spouse: client.ss_spouse,
    pension: client.pension,
    other_income: client.other_income,
    widow_analysis: client.widow_analysis,
    // include_niit changes the widow-scenario NIIT tax (widow.ts) — must be
    // hashed or toggling it in the report drawer serves a stale projection.
    include_niit: client.include_niit,
    // GI-specific fields
    blueprint_type: client.blueprint_type,
    payout_type: client.payout_type,
    income_start_age: client.income_start_age,
    guaranteed_rate_of_return: client.guaranteed_rate_of_return,
    roll_up_option: client.roll_up_option,
    payout_option: client.payout_option,
    // GI 4-phase model fields
    gi_conversion_years: client.gi_conversion_years,
    gi_conversion_bracket: client.gi_conversion_bracket,
    // Legacy/no-income mode flips the whole GI projection (no income phase +
    // forced RMDs in the baseline) — MUST be hashed or toggling it serves a
    // stale income-mode projection.
    gi_legacy_mode: client.gi_legacy_mode,
    // AUM split-allocation
    aum_allocation_percent: client.aum_allocation_percent,
    aum_fee_percent: client.aum_fee_percent,
    aum_dividend_yield: client.aum_dividend_yield,
    aum_turnover_percent: client.aum_turnover_percent,
    aum_withdrawal_years: client.aum_withdrawal_years,
    aum_growth_rate: client.aum_growth_rate,
    ltcg_rate: client.ltcg_rate,
    // Advisory fee on managed assets. Both fields change balances on one or
    // both sides, so both must be hashed or editing them serves a stale
    // projection (same staleness class as penalty_free_scope / target_irmaa_tier).
    advisory_fee_percent: client.advisory_fee_percent ?? null,
    advisory_fee_in_baseline: client.advisory_fee_in_baseline ?? null,
    // Flipping the destination switches between two completely different
    // strategies, so it MUST invalidate the cached projection.
    aum_destination: client.aum_destination ?? null,
    // Per-scenario rider fee override changes the annuity's balance every
    // surrender year, so it must invalidate the cached projection.
    rider_fee_percent: client.rider_fee_percent ?? null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(relevantFields)).digest('hex');
}

// Map conversion_type to strategy name for display
function getStrategyFromConversionType(conversionType?: string): string {
  switch (conversionType) {
    case 'optimized_amount': return 'moderate';
    case 'partial_amount': return 'moderate'; // Partial is bracket-fill capped at total — same risk profile as optimized
    case 'fixed_amount': return 'conservative';
    case 'full_conversion': return 'aggressive';
    case 'no_conversion': return 'conservative';
    default: return 'moderate';
  }
}

/**
 * Combine the Roth-side YearlyResult array with the AUM-side YearlyResult
 * array element-wise. Used by the split-allocation feature so the dashboard's
 * existing display logic (which reads blueprint_years for the strategy
 * column) sees one combined trajectory across both buckets.
 *
 * Sums balances + cash flows; adopts the Roth side for "who's the client"
 * fields like spouseAge, totalIncome breakdowns, etc. The AUM-only array is
 * stored separately so the report can show the bucket-level breakdown.
 */
function combineRothAndAum(roth: YearlyResult[], aum: YearlyResult[]): YearlyResult[] {
  const length = Math.min(roth.length, aum.length);
  const combined: YearlyResult[] = [];
  for (let i = 0; i < length; i++) {
    const r = roth[i];
    const a = aum[i];
    combined.push({
      // Identifiers come from the Roth side — they're the same calendar
      // year/age either way.
      year: r.year,
      age: r.age,
      spouseAge: r.spouseAge,
      // v90: survivor years file Single — display helpers re-price with this.
      filingStatus: r.filingStatus,

      // Balances: sum across both buckets.
      traditionalBalance: r.traditionalBalance + a.traditionalBalance,
      rothBalance: r.rothBalance + a.rothBalance,
      taxableBalance: r.taxableBalance + a.taxableBalance,

      // Cash flows
      rmdAmount: r.rmdAmount + a.rmdAmount,
      conversionAmount: r.conversionAmount + a.conversionAmount,
      ssIncome: r.ssIncome,
      pensionIncome: r.pensionIncome,
      otherIncome: r.otherIncome,
      totalIncome: r.totalIncome + (a.totalIncome ?? 0),

      // Taxes — both engines compute their own slice. Sum.
      federalTax: r.federalTax + a.federalTax,
      stateTax: r.stateTax + a.stateTax,
      niitTax: r.niitTax + a.niitTax,
      irmaaSurcharge: r.irmaaSurcharge + a.irmaaSurcharge,
      totalTax: r.totalTax + a.totalTax,
      // Credit is applied on the Roth side only (the AUM bucket isn't credited —
      // see known limitation); carry its per-year figure through for display.
      taxCreditApplied: r.taxCreditApplied,

      taxableSS: r.taxableSS,
      netWorth: r.netWorth + a.netWorth,

      // Surrender / cumulative — Roth side authoritative
      surrenderChargePercent: r.surrenderChargePercent,
      surrenderValue: r.surrenderValue,
      cumulativeDistributions: r.cumulativeDistributions,

      // Extended fields — sum where both buckets contribute
      traditionalBOY: (r.traditionalBOY ?? 0) + (a.traditionalBOY ?? 0),
      rothBOY: (r.rothBOY ?? 0) + (a.rothBOY ?? 0),
      taxableBOY: (r.taxableBOY ?? 0) + (a.taxableBOY ?? 0),
      traditionalGrowth: (r.traditionalGrowth ?? 0) + (a.traditionalGrowth ?? 0),
      rothGrowth: (r.rothGrowth ?? 0) + (a.rothGrowth ?? 0),
      taxableGrowth: (r.taxableGrowth ?? 0) + (a.taxableGrowth ?? 0),
      productBonusApplied: r.productBonusApplied,
      premiumBonusApplied: r.premiumBonusApplied,
      anniversaryBonusApplied: r.anniversaryBonusApplied,
      iraBasisRecovered: r.iraBasisRecovered,
      iraBasisRemaining: r.iraBasisRemaining,
      // AGI/MAGI/taxableIncome must include the AUM-side IRA pull — that
      // withdrawal IS taxable income at the IRS level. Without this the
      // combined row showed Total Income > AGI by tens of thousands when
      // both buckets are active, which is impossible by definition (AGI
      // can only differ from total income by adjustments, not by missing
      // entire income streams). Note: this is a DISPLAY consolidation —
      // each engine still computes tax on its own slice independently
      // (cross-engine bracket stacking is a v2 concern, see WISHLIST).
      magi: (r.magi ?? 0) + ((a.iraWithdrawal ?? 0)),
      agi: (r.agi ?? 0) + ((a.iraWithdrawal ?? 0)),
      standardDeduction: r.standardDeduction,
      taxableIncome: (r.taxableIncome ?? 0) + ((a.iraWithdrawal ?? 0)),
      federalTaxBracket: r.federalTaxBracket,
      irmaaTier: r.irmaaTier,
      federalTaxOnSS: r.federalTaxOnSS,
      federalTaxOnConversions: r.federalTaxOnConversions,
      federalTaxOnOrdinaryIncome: (r.federalTaxOnOrdinaryIncome ?? 0) + (a.federalTaxOnOrdinaryIncome ?? 0),
      stateTaxOnSS: r.stateTaxOnSS,
      stateTaxOnConversions: r.stateTaxOnConversions,
      stateTaxOnOrdinaryIncome: (r.stateTaxOnOrdinaryIncome ?? 0) + (a.stateTaxOnOrdinaryIncome ?? 0),
      totalIRAWithdrawal: (r.totalIRAWithdrawal ?? 0) + (a.totalIRAWithdrawal ?? 0),
      taxesPaidFromIRA: r.taxesPaidFromIRA,
      taxableBalanceNeeded: r.taxableBalanceNeeded,
      // Both engines can produce early-withdrawal penalties (Roth side: when
      // tax is paid from the IRA under 59½; AUM side: on every IRA-to-AUM
      // pull under 59½). Sum so the dashboard sees the full lifetime amount.
      earlyWithdrawalPenalty: (r.earlyWithdrawalPenalty ?? 0) + (a.earlyWithdrawalPenalty ?? 0),
      earlyPenaltyFromIra: r.earlyPenaltyFromIra,
      iraWithdrawal: (r.iraWithdrawal ?? 0) + (a.iraWithdrawal ?? 0),
      rothWithdrawal: r.rothWithdrawal,
      // AUM bucket subset fields — surface the AUM-side numbers separately
      // so the year-by-year deep-dive table can show "AUM Bucket Balance,"
      // "AUM Transfer," and "AUM Tax" columns without the advisor having to
      // mentally subtract the AUM portion out of taxableBalance / iraWithdrawal.
      aumBalance: a.taxableBalance,
      aumTransfer: a.iraWithdrawal ?? 0,
      aumTax: a.totalTax,
      // Brokerage-spending withdrawal absorbed by the AUM bucket (the
      // shortfall the Roth-side IRA couldn't satisfy because of the
      // allocation split). Already reflected in taxableBalance reduction —
      // this field is for narration / dashboard tooltips.
      aumScheduledWithdrawal: a.aumScheduledWithdrawal ?? 0,

      // GI fields stay on the Roth side
      incomeRiderValue: r.incomeRiderValue,
      accumulationValue: r.accumulationValue,
      incomePayoutAmount: r.incomePayoutAmount,
      riderFee: r.riderFee,
      // Advisory fee is the SUM of both buckets: the Roth side's balance-based
      // fee plus the AUM brokerage's own aum_fee_percent. Dropping it here made
      // the dashboard badge and the Advisory Fee column read $0 on the strategy
      // while the baseline showed a real figure, even though the fee HAD been
      // deducted from the Roth-side balances — the math was right, the
      // reported number was not.
      advisoryFee: (r.advisoryFee ?? 0) + (a.advisoryFee ?? 0),
      giPhase: r.giPhase,
      giIncomeNet: r.giIncomeNet,
      giCumulativeIncome: r.giCumulativeIncome,
      giRollUpGrowth: r.giRollUpGrowth,
      giPayoutRate: r.giPayoutRate,
      giConversionTax: r.giConversionTax,
    });
  }
  return combined;
}

function simulationToProjection(
  clientId: string,
  // The CLIENT's advisor (clients.user_id), not the viewer: the cache is
  // shared by everyone on the team who can see the client.
  userId: string,
  client: Client,
  result: SimulationResult,
  inputHash: string,
  giMetrics?: GIMetrics,
  aumYears: YearlyResult[] | null = null,
): ProjectionInsert {
  const lastBaseline = result.baseline[result.baseline.length - 1];
  const lastFormula = result.formula[result.formula.length - 1];
  const lastAum = aumYears && aumYears.length > 0 ? aumYears[aumYears.length - 1] : null;

  // Surface the held-back IRA's RMDs as a display-only "RMD (External)" column on
  // BOTH sides. These are already in each year's taxable income (they were folded
  // into non-SSI income before the sim), so this is purely a labeling/breakout —
  // it does NOT touch rmdAmount (which is load-bearing for cash-flow/PDF/summary
  // math). No-op when the client has no held-back balance.
  const externalRmdSchedule = computeHeldBackRmdSchedule(client);
  if (externalRmdSchedule.size > 0) {
    for (const y of result.baseline) y.externalRmd = externalRmdSchedule.get(y.year) ?? 0;
    for (const y of result.formula) y.externalRmd = externalRmdSchedule.get(y.year) ?? 0;
  }

  // Determine strategy from conversion_type or legacy strategy field
  const strategy = client.conversion_type
    ? getStrategyFromConversionType(client.conversion_type)
    : (client.strategy ?? 'moderate');

  // Calculate projection years from end_age - age or use legacy field
  const projectionYears = client.age && client.end_age
    ? client.end_age - client.age
    : (client.projection_years ?? 30);

  // The *_final_* balance and tax/heir columns are BIGINT (integer cents), but the
  // engines can emit a fractional-cent residue from float math (e.g. a vesting bonus
  // credited on a converted Roth balance → 66992289.00000001). Postgres rejects a
  // non-integer for a bigint column ("invalid input syntax for type bigint"), which
  // surfaced as a 500 on GET projections for the client whose numbers happened to land
  // on a residue (Jim Bonadio ticket). Round every bigint-bound scalar so a bad value
  // degrades gracefully instead of throwing: bi() for the NON-nullable columns (bad → 0),
  // biN() for the nullable ones (bad → null).
  const bi = (v: number): number => (Number.isFinite(v) ? Math.round(v) : 0);
  const biN = (v: number | null | undefined): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;

  return {
    client_id: clientId,
    user_id: userId,
    input_hash: inputHash,
    break_even_age: biN(result.breakEvenAge),
    total_tax_savings: bi(result.totalTaxSavings),
    heir_benefit: bi(result.heirBenefit),
    baseline_final_traditional: bi(lastBaseline.traditionalBalance),
    baseline_final_roth: bi(lastBaseline.rothBalance),
    baseline_final_taxable: bi(lastBaseline.taxableBalance),
    baseline_final_net_worth: bi(lastBaseline.netWorth),
    blueprint_final_traditional: bi(lastFormula.traditionalBalance),
    blueprint_final_roth: bi(lastFormula.rothBalance),
    blueprint_final_taxable: bi(lastFormula.taxableBalance),
    blueprint_final_net_worth: bi(lastFormula.netWorth),
    baseline_years: result.baseline,
    blueprint_years: result.formula,
    strategy,
    projection_years: projectionYears,
    // GI-specific metrics (null for Growth products)
    gi_annual_income_gross: biN(giMetrics?.annualIncomeGross),
    gi_annual_income_net: biN(giMetrics?.annualIncomeNet),
    gi_income_start_age: biN(giMetrics?.incomeStartAge),
    gi_depletion_age: biN(giMetrics?.depletionAge),
    gi_income_base_at_start: biN(giMetrics?.incomeBaseAtStart),
    gi_income_base_at_income_age: biN(giMetrics?.incomeBaseAtIncomeAge),
    gi_total_gross_paid: biN(giMetrics?.totalGrossPaid),
    gi_total_net_paid: biN(giMetrics?.totalNetPaid),
    gi_yearly_data: giMetrics?.yearlyData ?? null,
    gi_total_rider_fees: biN(giMetrics?.totalRiderFees),
    gi_payout_percent: giMetrics?.payoutPercent ?? null,
    gi_roll_up_description: giMetrics?.rollUpDescription ?? null,
    // GI 4-phase model fields
    gi_conversion_phase_years: giMetrics?.conversionPhaseYears ?? null,
    gi_purchase_age: biN(giMetrics?.purchaseAge),
    gi_purchase_amount: biN(giMetrics?.purchaseAmount),
    gi_total_conversion_tax: biN(giMetrics?.totalConversionTax),
    gi_deferral_years: giMetrics?.deferralYears ?? null,
    // GI comparison metrics
    gi_strategy_annual_income_net: biN(giMetrics?.comparison?.strategyAnnualIncomeNet),
    gi_baseline_annual_income_gross: biN(giMetrics?.comparison?.baselineAnnualIncomeGross),
    gi_baseline_annual_income_net: biN(giMetrics?.comparison?.baselineAnnualIncomeNet),
    gi_baseline_annual_tax: biN(giMetrics?.comparison?.baselineAnnualTax),
    gi_baseline_income_base: biN(giMetrics?.comparison?.baselineIncomeBase),
    gi_annual_income_advantage: biN(giMetrics?.comparison?.annualIncomeAdvantage),
    gi_lifetime_income_advantage: biN(giMetrics?.comparison?.lifetimeIncomeAdvantage),
    gi_tax_free_wealth_created: biN(giMetrics?.comparison?.taxFreeWealthCreated),
    gi_break_even_years: giMetrics?.comparison?.breakEvenYears ?? null,
    gi_break_even_age: biN(giMetrics?.comparison?.breakEvenAge),
    gi_percent_improvement: giMetrics?.comparison?.percentImprovement ?? null,
    gi_baseline_yearly_data: giMetrics?.baselineYearlyData ?? null,

    // AUM bucket — null when split-allocation isn't active.
    aum_years: aumYears,
    aum_final_balance: biN(lastAum ? lastAum.taxableBalance : null),
    // Only written for QLAC clients so a deploy that lands before the
    // 20260918 projections migration can't break every non-QLAC insert.
    ...(isQlacActive(client)
      ? {
          baseline_final_qlac_death_benefit: biN(finalQlacDeathBenefit(result.baseline)),
          blueprint_final_qlac_death_benefit: biN(finalQlacDeathBenefit(result.formula)),
        }
      : {}),
  };
}

/**
 * Run the AUM bucket if the client has aum_allocation_percent > 0, then
 * return the combined Roth+AUM YearlyResult array (replacing result.formula)
 * + the AUM-only array stored separately.
 *
 * The Roth engine still ran on the SPLIT slice — we don't re-run it here.
 * What we do is take its already-computed strategy years and fold the AUM
 * bucket on top, so blueprint_years carries the combined trajectory.
 *
 * IRA-side shortfall plumbing: when the user schedules `client.withdrawals`
 * but the AUM allocation pushed the Roth-side IRA balance below the
 * requested amount, the Roth engine silently clipped the withdrawal to $0.
 * We compute the per-year shortfall (requested-from-qualified MINUS what
 * the Roth side actually pulled) and pass it into the AUM engine so the
 * brokerage absorbs the difference. This is the fix for ticket 34b54286
 * ("100% AUM, $138K/yr withdrawals, much less shows up in chart").
 */
function runAumOverlay(client: Client, result: SimulationResult): { combinedFormula: YearlyResult[]; aumYears: YearlyResult[] | null } {
  // Only the TAXABLE destination gets a second engine. With aum_destination
  // 'roth' the slice never leaves the IRA as a brokerage transfer — it is Roth
  // converted inside the main engine as a managed sleeve — so running the
  // overlay too would carve the money out twice.
  if (!aumSliceGoesToTaxableBrokerage(client)) return { combinedFormula: result.formula, aumYears: null };
  const pct = client.aum_allocation_percent ?? 0;
  if (pct <= 0) return { combinedFormula: result.formula, aumYears: null };

  const startingIraPortion = Math.round((client.qualified_account_value ?? 0) * (pct / 100));
  if (startingIraPortion <= 0) return { combinedFormula: result.formula, aumYears: null };

  const startYear = result.formula[0]?.year ?? new Date().getFullYear();
  const projectionYears = result.formula.length;

  // Build per-year IRA-side shortfall: what the Roth-side engine couldn't
  // satisfy. We count both 'ira'-source and 'auto'-source entries, since
  // 'auto' falls through to IRA after Roth is exhausted; the Roth side's
  // (iraWithdrawal + rothWithdrawal) is the real-world satisfied amount
  // for that pair of sources. 'roth'-only entries are excluded — the AUM
  // brokerage isn't a Roth substitute.
  const iraShortfallByYear = new Map<number, number>();
  for (const ry of result.formula) {
    const requested = requestedFromQualifiedForYear(client, ry.year);
    if (requested <= 0) continue;
    const satisfied = (ry.iraWithdrawal ?? 0) + (ry.rothWithdrawal ?? 0);
    const shortfall = Math.max(0, requested - satisfied);
    if (shortfall > 0) iraShortfallByYear.set(ry.year, shortfall);
  }

  const aumYears = runAumScenario({
    startingIraPortion,
    client,
    startYear,
    projectionYears,
    iraShortfallByYear,
  });

  const combinedFormula = combineRothAndAum(result.formula, aumYears);
  return { combinedFormula, aumYears };
}

/**
 * Build a "split client" — a shallow copy of the client whose
 * qualified_account_value is reduced to the Roth-side slice. Used so the
 * existing Roth engines run on the right starting balance when split
 * allocation is on.
 */
function buildRothSideClient(client: Client): Client {
  // Roth destination: do NOT carve the IRA. The whole balance runs through the
  // conversion engine so the conversion stays bracket- and IRMAA-aware, and the
  // allocation becomes a share of each conversion instead (see
  // lib/calculations/utils/aum-destination.ts).
  if (!aumSliceGoesToTaxableBrokerage(client)) return client;
  const pct = client.aum_allocation_percent ?? 0;
  if (pct <= 0) return client;
  const reduced = Math.round((client.qualified_account_value ?? 0) * (1 - pct / 100));
  // After-tax basis is spread pro-rata across the whole IRA, so the Roth-side
  // slice carries only its share. (The AUM engine doesn't apply basis to its
  // own pulls yet — a known v1 gap; those stay fully taxable.)
  const basis = client.ira_basis ?? 0;
  return {
    ...client,
    qualified_account_value: reduced,
    ...(basis > 0 ? { ira_basis: Math.round(basis * (1 - pct / 100)) } : {}),
  };
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: clientId } = await context.params;
    const supabase = await createClient();

    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Scope by workspace access (lib/auth/team-access.ts). Platform admins do NOT pull other
    // advisors' projections through this route — same Sharon-Veasie reason.
    const visibleUserIds = await getVisibleUserIds(supabase, user.id);
    const { data: client, error: clientError } = await supabase
      .from('clients')
      .select('*')
      .eq('id', clientId)
      .in('user_id', visibleUserIds)
      .single();

    if (clientError) {
      if (clientError.code === 'PGRST116') {
        return NextResponse.json({ error: 'Client not found' }, { status: 404 });
      }
      throw clientError;
    }

    // Load the custom product config (if any) BEFORE hashing — its updated_at
    // and config must be part of the cache key so edits invalidate.
    // Look it up under the CLIENT'S owner, not the viewer — when a team
    // member views the team_owner's client, the custom_product_id belongs
    // to the owner. Looking it up under the viewer would silently return
    // null and the projection would fall back to system defaults (wrong
    // bonus %, surrender schedule, etc.).
    const typedClient = withResolvedStateTaxRate(withExactBirthDates(client as Client));
    const customProduct = typedClient.custom_product_id
      ? await getClientCustomProduct(typedClient.user_id, typedClient.custom_product_id)
      : null;

    const inputHash = generateInputHash(typedClient, customProduct);

    // Check cache
    const { data: existingProjection } = await supabase
      .from('projections')
      .select('*')
      .eq('client_id', clientId)
      .eq('input_hash', inputHash)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    if (existingProjection) {
      return NextResponse.json({ projection: existingProjection, cached: true } as ProjectionResponse);
    }

    // Check scenario run limit (only for non-cached runs)
    const usageCheck = await checkUsageLimit(user.id, 'scenario_runs');
    if (!usageCheck.allowed) {
      return NextResponse.json(
        {
          error: 'Scenario limit reached',
          message: `You've used ${usageCheck.current}/${usageCheck.limit} scenarios this month. Upgrade to Pro for unlimited scenarios.`,
          current: usageCheck.current,
          limit: usageCheck.limit,
          showUpgrade: true,
        },
        { status: 403 }
      );
    }

    // Run simulation - dispatch to GI or standard engine based on product type.
    // customProduct (loaded above) is passed through so the resolver can overlay
    // its config on top of the system preset for engine-internal data.
    //
    // When client.aum_allocation_percent > 0, we additionally:
    //   1. Run the chosen Roth engine on the REDUCED slice (Roth side)
    //   2. Run the AUM engine on the AUM slice
    //   3. Combine year-by-year so blueprint_years reflects the FULL strategy
    //   The baseline always runs on the full IRA — that's the "do nothing"
    //   comparison the advisor wants to anchor against.
    const formulaType = typedClient.blueprint_type as FormulaType;
    const isGI = formulaType && isGuaranteedIncomeProduct(formulaType);
    // Held-back Traditional IRA overlay: folds the external IRA's RMDs into
    // ordinary income (both sides) before the sims, so the conversion is taxed
    // in the right brackets. No-op when the feature is off (returns typedClient).
    const clientForSim = applyHeldBackIraRmd(typedClient);
    // QLAC: carve the premium out of the IRA and fold its payouts into ordinary
    // income before the sims. Strategy side always; the do-nothing baseline only
    // when the client already owns the contract (qlac_in_baseline). No-op
    // without a QLAC. Runs AFTER the held-back overlay so both income streams
    // land in the same table.
    // Strategy-side base: the QLAC premium comes off the top BEFORE the AUM
    // split, so both the Roth-side slice and the AUM slice are cut from the
    // remaining IRA (runAumOverlay must see this same client).
    const { baselineClient, strategyClient, qlacStrategyOnly } = resolveQlacSides(clientForSim);
    // AUM split: the Roth side must see the AUM bucket's IRA pulls as MAGI so the
    // IRMAA cap and lookback hold on the COMBINED income (utils/aum-magi.ts).
    const rothSideClient = withAumPullMagi(buildRothSideClient(strategyClient), strategyClient);
    // The baseline must be re-run on its own inputs whenever the strategy's
    // starting IRA differs from the do-nothing IRA (AUM split, strategy-only QLAC).
    // Only a TAXABLE AUM split changes the strategy's starting IRA; the Roth
    // destination leaves both sides starting from the same balance.
    const needsOwnBaseline = aumSliceGoesToTaxableBrokerage(typedClient) || qlacStrategyOnly;
    const baselineSimInput = createSimulationInput(baselineClient, customProduct);
    const rothSimInput = createSimulationInput(rothSideClient, customProduct);
    let projectionInsert: ProjectionInsert;
    if (isGI) {
      // For GI products with split-allocation, the GI calculation also needs
      // to run against the reduced Roth-side balance. The baseline-side of
      // the GI result is replaced with a full-balance baseline below so the
      // "do nothing" comparison stays honest.
      let giSplitResult = runGuaranteedIncomeSimulation(rothSimInput);
      giSplitResult = fundConvTaxFromIraIfShort(clientForSim, rothSideClient, customProduct, runGuaranteedIncomeSimulation, giSplitResult);
      // With a full-IRA baseline, the GI comparison metrics (baseline annual
      // income, baseline yearly data) must come from that run too — otherwise
      // the GI dashboard sizes the baseline annuity on the carved IRA while
      // baseline_years shows the full one.
      const fullRun = needsOwnBaseline ? runGuaranteedIncomeSimulation(baselineSimInput) : null;
      const baselineFull = fullRun ? fullRun.baseline : giSplitResult.baseline;
      const giMetrics = fullRun ? recomputeGIComparison(clientForSim, giSplitResult, fullRun) : giSplitResult.giMetrics;
      const splitWithFullBaseline = { ...giSplitResult, baseline: baselineFull };
      const { combinedFormula, aumYears } = runAumOverlay(strategyClient, splitWithFullBaseline);
      const finalResult = { ...splitWithFullBaseline, formula: combinedFormula };
      // Headline metrics on the rows actually stored: the engine computed them
      // against the split run's own (carved) baseline, before the full-IRA
      // baseline swap and the AUM combine. No-op when neither applies.
      Object.assign(finalResult, computeGISummaryMetrics(clientForSim, finalResult.baseline, finalResult.formula));
      // Held-back IRA residual (tier 2): fold the strategy's after-tax RMD-tax
      // advantage on the held-back IRA into the strategy net worth. No-op when
      // there's no held-back balance. Runs on the combined (post-AUM) formula.
      applyHeldBackResidualToStrategy(typedClient, finalResult);
      applyQlacToResult(typedClient, finalResult);
      projectionInsert = simulationToProjection(clientId, typedClient.user_id, typedClient, finalResult, inputHash, giMetrics, aumYears);
    } else if (isGrowthProduct(formulaType)) {
      let splitResult = runGrowthSimulation(rothSimInput);
      splitResult = fundConvTaxFromIraIfShort(clientForSim, rothSideClient, customProduct, runGrowthSimulation, splitResult);
      const baselineFull = needsOwnBaseline
        ? runGrowthSimulation(baselineSimInput).baseline
        : splitResult.baseline;
      const splitWithFullBaseline = { ...splitResult, baseline: baselineFull };
      const { combinedFormula, aumYears } = runAumOverlay(strategyClient, splitWithFullBaseline);
      const finalResult = { ...splitWithFullBaseline, formula: combinedFormula };
      // Headline metrics on the rows actually stored: the engine computed them
      // against the split run's own (carved) baseline, before the full-IRA
      // baseline swap and the AUM combine. No-op when neither applies.
      Object.assign(finalResult, computeGrowthSummaryMetrics(clientForSim, finalResult.baseline, finalResult.formula));
      // Held-back IRA residual (tier 2): fold the strategy's after-tax RMD-tax
      // advantage on the held-back IRA into the strategy net worth. No-op when
      // there's no held-back balance. Runs on the combined (post-AUM) formula.
      applyHeldBackResidualToStrategy(typedClient, finalResult);
      applyQlacToResult(typedClient, finalResult);
      projectionInsert = simulationToProjection(clientId, typedClient.user_id, typedClient, finalResult, inputHash, undefined, aumYears);
    } else {
      let splitResult = runSimulation(rothSimInput);
      splitResult = fundConvTaxFromIraIfShort(clientForSim, rothSideClient, customProduct, runSimulation, splitResult);
      const baselineFull = needsOwnBaseline
        ? runSimulation(baselineSimInput).baseline
        : splitResult.baseline;
      const splitWithFullBaseline = { ...splitResult, baseline: baselineFull };
      const { combinedFormula, aumYears } = runAumOverlay(strategyClient, splitWithFullBaseline);
      const finalResult = { ...splitWithFullBaseline, formula: combinedFormula };
      // Headline metrics on the rows actually stored: the engine computed them
      // against the split run's own (carved) baseline, before the full-IRA
      // baseline swap and the AUM combine. No-op when neither applies.
      Object.assign(finalResult, computeStandardSummaryMetrics(clientForSim, finalResult.baseline, finalResult.formula));
      // Held-back IRA residual (tier 2): fold the strategy's after-tax RMD-tax
      // advantage on the held-back IRA into the strategy net worth. No-op when
      // there's no held-back balance. Runs on the combined (post-AUM) formula.
      applyHeldBackResidualToStrategy(typedClient, finalResult);
      applyQlacToResult(typedClient, finalResult);
      projectionInsert = simulationToProjection(clientId, typedClient.user_id, typedClient, finalResult, inputHash, undefined, aumYears);
    }

    const { data: newProjection, error: insertError } = await supabase
      .from('projections')
      .insert(projectionInsert)
      .select()
      .single();

    if (insertError) throw insertError;

    // Increment usage (fire-and-forget)
    incrementUsage(user.id, 'scenario_runs').catch(console.error);

    return NextResponse.json({ projection: newProjection, cached: false } as ProjectionResponse);
  } catch (error) {
    console.error('Projection error:', error);
    return NextResponse.json({ error: 'Failed to generate projection' }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: clientId } = await context.params;
    const supabase = await createClient();

    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Same ownership scope as GET — see comment there for why.
    const visibleUserIdsForPost = await getVisibleUserIds(supabase, user.id);
    const { data: client, error: clientError } = await supabase
      .from('clients')
      .select('*')
      .eq('id', clientId)
      .in('user_id', visibleUserIdsForPost)
      .single();

    if (clientError) {
      if (clientError.code === 'PGRST116') {
        return NextResponse.json({ error: 'Client not found' }, { status: 404 });
      }
      throw clientError;
    }

    // Check scenario run limit (POST always recalculates)
    const usageCheck = await checkUsageLimit(user.id, 'scenario_runs');
    if (!usageCheck.allowed) {
      return NextResponse.json(
        {
          error: 'Scenario limit reached',
          message: `You've used ${usageCheck.current}/${usageCheck.limit} scenarios this month. Upgrade to Pro for unlimited scenarios.`,
          current: usageCheck.current,
          limit: usageCheck.limit,
          showUpgrade: true,
        },
        { status: 403 }
      );
    }

    const typedClient = withResolvedStateTaxRate(withExactBirthDates(client as Client));
    // Look up the custom product under the CLIENT'S owner — same reason as
    // the GET handler. Team members would otherwise lose the configured
    // carrier values and silently get system defaults.
    const customProduct = typedClient.custom_product_id
      ? await getClientCustomProduct(typedClient.user_id, typedClient.custom_product_id)
      : null;

    const inputHash = generateInputHash(typedClient, customProduct);
    // Same split-allocation flow as the GET handler — runs the chosen Roth
    // engine on the reduced slice, the AUM engine on the AUM slice, combines
    // them, and stores aum_years separately.
    const formulaType = typedClient.blueprint_type as FormulaType;
    const isGI = formulaType && isGuaranteedIncomeProduct(formulaType);
    // Held-back Traditional IRA overlay: folds the external IRA's RMDs into
    // ordinary income (both sides) before the sims, so the conversion is taxed
    // in the right brackets. No-op when the feature is off (returns typedClient).
    const clientForSim = applyHeldBackIraRmd(typedClient);
    // QLAC: carve the premium out of the IRA and fold its payouts into ordinary
    // income before the sims. Strategy side always; the do-nothing baseline only
    // when the client already owns the contract (qlac_in_baseline). No-op
    // without a QLAC. Runs AFTER the held-back overlay so both income streams
    // land in the same table.
    // Strategy-side base: the QLAC premium comes off the top BEFORE the AUM
    // split, so both the Roth-side slice and the AUM slice are cut from the
    // remaining IRA (runAumOverlay must see this same client).
    const { baselineClient, strategyClient, qlacStrategyOnly } = resolveQlacSides(clientForSim);
    // AUM split: the Roth side must see the AUM bucket's IRA pulls as MAGI so the
    // IRMAA cap and lookback hold on the COMBINED income (utils/aum-magi.ts).
    const rothSideClient = withAumPullMagi(buildRothSideClient(strategyClient), strategyClient);
    // The baseline must be re-run on its own inputs whenever the strategy's
    // starting IRA differs from the do-nothing IRA (AUM split, strategy-only QLAC).
    // Only a TAXABLE AUM split changes the strategy's starting IRA; the Roth
    // destination leaves both sides starting from the same balance.
    const needsOwnBaseline = aumSliceGoesToTaxableBrokerage(typedClient) || qlacStrategyOnly;
    const baselineSimInput = createSimulationInput(baselineClient, customProduct);
    const rothSimInput = createSimulationInput(rothSideClient, customProduct);

    let projectionInsert: ProjectionInsert;
    if (isGI) {
      let giSplitResult = runGuaranteedIncomeSimulation(rothSimInput);
      giSplitResult = fundConvTaxFromIraIfShort(clientForSim, rothSideClient, customProduct, runGuaranteedIncomeSimulation, giSplitResult);
      // With a full-IRA baseline, the GI comparison metrics (baseline annual
      // income, baseline yearly data) must come from that run too — otherwise
      // the GI dashboard sizes the baseline annuity on the carved IRA while
      // baseline_years shows the full one.
      const fullRun = needsOwnBaseline ? runGuaranteedIncomeSimulation(baselineSimInput) : null;
      const baselineFull = fullRun ? fullRun.baseline : giSplitResult.baseline;
      const giMetrics = fullRun ? recomputeGIComparison(clientForSim, giSplitResult, fullRun) : giSplitResult.giMetrics;
      const splitWithFullBaseline = { ...giSplitResult, baseline: baselineFull };
      const { combinedFormula, aumYears } = runAumOverlay(strategyClient, splitWithFullBaseline);
      const finalResult = { ...splitWithFullBaseline, formula: combinedFormula };
      // Headline metrics on the rows actually stored: the engine computed them
      // against the split run's own (carved) baseline, before the full-IRA
      // baseline swap and the AUM combine. No-op when neither applies.
      Object.assign(finalResult, computeGISummaryMetrics(clientForSim, finalResult.baseline, finalResult.formula));
      // Held-back IRA residual (tier 2): fold the strategy's after-tax RMD-tax
      // advantage on the held-back IRA into the strategy net worth. No-op when
      // there's no held-back balance. Runs on the combined (post-AUM) formula.
      applyHeldBackResidualToStrategy(typedClient, finalResult);
      applyQlacToResult(typedClient, finalResult);
      projectionInsert = simulationToProjection(clientId, typedClient.user_id, typedClient, finalResult, inputHash, giMetrics, aumYears);
    } else if (isGrowthProduct(formulaType)) {
      let splitResult = runGrowthSimulation(rothSimInput);
      splitResult = fundConvTaxFromIraIfShort(clientForSim, rothSideClient, customProduct, runGrowthSimulation, splitResult);
      const baselineFull = needsOwnBaseline
        ? runGrowthSimulation(baselineSimInput).baseline
        : splitResult.baseline;
      const splitWithFullBaseline = { ...splitResult, baseline: baselineFull };
      const { combinedFormula, aumYears } = runAumOverlay(strategyClient, splitWithFullBaseline);
      const finalResult = { ...splitWithFullBaseline, formula: combinedFormula };
      // Headline metrics on the rows actually stored: the engine computed them
      // against the split run's own (carved) baseline, before the full-IRA
      // baseline swap and the AUM combine. No-op when neither applies.
      Object.assign(finalResult, computeGrowthSummaryMetrics(clientForSim, finalResult.baseline, finalResult.formula));
      // Held-back IRA residual (tier 2): fold the strategy's after-tax RMD-tax
      // advantage on the held-back IRA into the strategy net worth. No-op when
      // there's no held-back balance. Runs on the combined (post-AUM) formula.
      applyHeldBackResidualToStrategy(typedClient, finalResult);
      applyQlacToResult(typedClient, finalResult);
      projectionInsert = simulationToProjection(clientId, typedClient.user_id, typedClient, finalResult, inputHash, undefined, aumYears);
    } else {
      let splitResult = runSimulation(rothSimInput);
      splitResult = fundConvTaxFromIraIfShort(clientForSim, rothSideClient, customProduct, runSimulation, splitResult);
      const baselineFull = needsOwnBaseline
        ? runSimulation(baselineSimInput).baseline
        : splitResult.baseline;
      const splitWithFullBaseline = { ...splitResult, baseline: baselineFull };
      const { combinedFormula, aumYears } = runAumOverlay(strategyClient, splitWithFullBaseline);
      const finalResult = { ...splitWithFullBaseline, formula: combinedFormula };
      // Headline metrics on the rows actually stored: the engine computed them
      // against the split run's own (carved) baseline, before the full-IRA
      // baseline swap and the AUM combine. No-op when neither applies.
      Object.assign(finalResult, computeStandardSummaryMetrics(clientForSim, finalResult.baseline, finalResult.formula));
      // Held-back IRA residual (tier 2): fold the strategy's after-tax RMD-tax
      // advantage on the held-back IRA into the strategy net worth. No-op when
      // there's no held-back balance. Runs on the combined (post-AUM) formula.
      applyHeldBackResidualToStrategy(typedClient, finalResult);
      applyQlacToResult(typedClient, finalResult);
      projectionInsert = simulationToProjection(clientId, typedClient.user_id, typedClient, finalResult, inputHash, undefined, aumYears);
    }

    const { data: newProjection, error: insertError } = await supabase
      .from('projections')
      .insert(projectionInsert)
      .select()
      .single();

    if (insertError) throw insertError;

    // Increment usage (fire-and-forget)
    incrementUsage(user.id, 'scenario_runs').catch(console.error);

    return NextResponse.json({ projection: newProjection, cached: false } as ProjectionResponse);
  } catch (error) {
    console.error('Projection error:', error);
    return NextResponse.json({ error: 'Failed to generate projection' }, { status: 500 });
  }
}
