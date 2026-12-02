# Wishlist

Internal backlog of ideas we've discussed but aren't actively building. Not a roadmap — just a parking lot so nothing gets lost. Move items out to `.planning/` when we decide to pick them up.

---

## AI Assistant Chat for Advisors

**The pitch:** Advisors struggle with theory and the "why" behind the numbers. Today they ping Hamza, who pings Claude. An in-app chat would let them self-serve.

**Two tiers:**

### Tier 1 — Generic (theory chat)
- Scope: Roth conversion theory, baseline-vs-strategy methodology, Growth FIA vs GI product types, IRMAA mechanics, 4-phase GI model, early-withdrawal penalty rules, etc.
- Build: Claude API + system prompt loaded with curated methodology docs (`/docs/methodology/*.md`).
- Knowledge base discipline: every feature PR must update the relevant methodology doc — that's the only thing that keeps it from drifting.
- With Claude's 1M context, skip RAG for V1. Just concatenate docs into the system prompt.
- Estimated effort: **3–5 days** for a solid V1.
- Cost: ~$0.01–0.05 per message at Sonnet pricing.

### Tier 2 — Specific (client-aware)
- Builds on Tier 1. Adds tool calls over Supabase: `getClient`, `getProjection`, `explainYear(id, year)`, `whyThisConversionSize`, etc.
- Advisor asks "why is the 2028 conversion $87K?" — the model pulls real numbers via tools, doesn't hallucinate dollar figures.
- Supabase RLS handles auth so advisors only see their own clients.
- Estimated effort: **1–2 weeks on top of Tier 1**.

**Risks to design around:**
1. Hallucination on tax rules — mitigate by citing the methodology doc or actual engine output, not free-recall.
2. Liability ("the AI said I could do X") — persistent disclaimer + "confirm with a tax professional" framing.
3. Knowledge-base drift — this is a process problem. Add "update methodology doc" to the definition-of-done.

**Recommended path:** Ship Tier 1 first, measure usage, then layer Tier 2 on top if advisors actually use it.

---

## Partial Annuity Deposit (split IRA: annuity + remaining tax-deferred IRA)

**The pitch:** Advisors want to put only *part* of a client's IRA into the annuity and leave the rest in a **tax-deferred IRA** they keep converting/withdrawing from. Today the annuity strategy assumes the **entire** qualified balance is the annuity premium — there's no field to deposit only, say, $500K and hold the remainder back.

**Why AUM isn't the answer:** the only existing carve-out is the AUM bucket, but by design (`lib/calculations/scenarios/aum.ts`) it pulls that slice *out* of the IRA, taxes it at ordinary rates, and lands it in a **taxable** brokerage. Advisors who want the remainder to stay **tax-deferred** (no immediate tax, still subject to RMDs, still convertible) have no option.

**What it requires (why it's not a quick fix):** a new third bucket — a *remaining tax-deferred IRA* that runs alongside the annuity with its own:
- growth, RMDs (age 73/75), and ordinary-income tax on distributions,
- Roth conversions sourced from it,
- correct baseline-vs-strategy accounting so the comparison stays fair,
- a "premium / amount into annuity" input distinct from "total IRA balance."

Touches the conversion engine, RMD logic, and the baseline comparator — needs design + careful testing, not a patch.

**Today's workaround:** set the client's IRA balance to just the amount going into the annuity (e.g. $500K) to illustrate the annuity + conversion strategy on that slice; the remaining IRA is shown separately, not blended into the same projection.

**Demand signal:** requested by Daven Sharma (re: Suzanne Marcus, ticket Jun 2026) — also blocks his related "Report data" ticket. Adjacent to other "more flexible deposit/allocation" asks (e.g. Allianz 222 legacy-only / no-income). Also Tim Wright (re: Jim, ticket Jun 30 2026): $5.15M pre-tax but only $1–2M into the annuity — currently the scenario converts against the full $5M. Workaround given: either set IRA balance to the annuity slice, or use `partial_amount` with `target_partial_amount` = annuity amount to cap total conversions while keeping the full balance's RMDs realistic.

**Estimated effort:** **1–2 weeks** (new engine bucket + UI inputs + baseline accounting + tests).

---

## SS-taxation & IRMAA cost breakout on the report/PDF

**The pitch:** Advisors want to show the client the *cost* of (a) Social Security being taxed and (b) IRMAA Medicare surcharges as their own line items. Today neither is itemized: IRMAA is only rolled into the **"Total Costs (Taxes + IRMAA)"** line on the Legacy/Wealth page and folded into the **"Net (After-Tax)"** income columns; SS taxation isn't separated at all (the income tables show **"Taxable SS"** — the *amount* of SS subject to tax — but never the tax *dollars* attributable to it, which are blended into total federal tax).

**What it requires (mostly display, data already exists):** the engine already tracks `irmaaSurcharge` and `taxableSS` per year (`YearlyResult`), so this is largely a reporting/template change in `app/api/generate-pdf/route.ts` + `templates/pdf-template.html` (and mirror in the dashboard):
- a standalone **IRMAA** line/column (shows $0 when MAGI is under the threshold, real surcharges when not),
- an **"estimated tax attributable to SS"** figure per year (marginal: tax with vs without the taxable-SS portion — same pattern as `marginal-conversion-tax.ts` / `marginal-rmd-tax.ts`),
- optionally a **Baseline vs Strategy** comparison of both, to show the conversion reduces future SS taxation / IRMAA.

**Scope to confirm with requester:** which of the three above they actually want — they read differently and build differently.

**Note:** for low-income clients IRMAA is genuinely $0 (MAGI never crosses ~$106K single / ~$212K MFJ), so a standalone IRMAA line will legitimately show zeros for many clients — that's correct, not a gap.

**Demand signal:** requested by Jorge L. Tola (re: Dale Williams, ticket Jun 19 2026 — "SS & IRMMA"). Dale's own IRMAA is $0 (single, FL, 10–12% bracket), so his report has nothing to show; the ask is really about higher-income clients and clearer itemization.

**Estimated effort:** **2–4 days** (reporting/template + a marginal-SS-tax helper + tests; no engine-math changes).

---

## Explicit birth-year / RMD-start-age control

**The pitch:** Let advisors set a client's **birth year (or DOB), or override the RMD start age** directly, instead of the engine inferring it from the entered `age`.

**Why:** RMD start age is 73 (born 1951–1959) vs 75 (born 1960+) under SECURE 2.0. The engine derives birth year from `age` (`getBirthYearFromAge`), which is imprecise right at the 1959/1960 boundary — a client entered as a round age can land on the wrong side. The DOB field exists in the schema but its input section (`PersonalInfoSection`) is an **orphan** (not rendered in the live form), and DOB is auto-generated as Jan-1-of-(year−age) on save. So there's no live way to pin the exact birth year.

**What it requires:** wire a birth-year (or DOB) input into the live client form, and have the engine prefer it over age-derived birth year for RMD timing. Small — the engine already supports DOB; mostly a form/UX change + deciding precedence.

**⚠️ UPGRADED Aug 2026 — this IS a correctness gap, not just a convenience.** The note below was too generous. Two distinct failures, both silent:

1. **RMD timing is a year late for anyone whose birthday hasn't passed yet.** The engine ages clients as `age + yearOffset`, so a client entered at their *current* age reaches the RMD age one calendar year later than reality. RMDs are owed for the year you **attain** the age, not from your birthday. Jason Beyer / Jainarayn Singh (Aug 2026): 72 now, turns 73 next month, so 2026 is his first RMD year at ~$76K — the projection showed nothing until 2027, which materially changed his conversion sizing. This is wrong for roughly **half of all clients** — anyone whose birthday falls after the day the record was created.
2. **The 1959/1960 boundary is a TWO-year error.** Born Nov 1959, entered Aug 2026 at current age 66 → derived birth year `2026 − 66 = 1960` → `getRMDStartAge` returns **75** instead of **73**. Anyone born Oct–Dec 1959 (and Oct–Dec 1950 on the 72/73 line) is affected.

**Today's workaround:** enter the age the client will be on **Dec 31 of the current year**. That fixes both failures at once, because the derived birth year then comes out right. It is documented nowhere in the UI — advisors have to be told. Caveat: every other age input (conversion start/end, SS claim age) shares the convention and shifts with it, so the conversion **end age must be bumped by one** to keep the same calendar horizon.

**The DOB field is an active decoy.** `personal-info.tsx:51-59` renders a "Date of Birth" input, but `client-form.tsx:254-257` unconditionally overwrites `date_of_birth` with `${currentYear - data.age}-01-01` on every save. Anything typed there is discarded — so it looks like the fix and isn't. Either wire it up or remove it. Note this also means **every stored `date_of_birth` is synthesized** (`YYYY-01-01`) and can't be trusted for a backfill.

**Demand signal:** Lori Avant (mtwentyone.com), Jun 22 2026 — "would be helpful to be able to edit this based on birth year." Jason Beyer (wealthbridgesolutions.com), Aug 2026 — hit the RMD-timing failure directly on a live client.

**Estimated effort:** **1–2 days** (form field + engine precedence + tests); +half a day to re-prompt existing clients, whose synthesized DOBs are unusable.

---

## Tax credits input (offset tax dollar-for-dollar)

**The pitch:** Let advisors enter **tax credits** (e.g. disaster-relief carryover credits, foreign tax credits, etc.) that reduce the tax owed **dollar-for-dollar** — distinct from the `additional_deductions` field (shipped June 2026), which reduces taxable *income*. A $300K credit wipes out $300K of tax; a $300K deduction only saves marginal-rate × $300K (~$96K at 32%). So deductions are NOT a usable proxy for credits.

**What it requires:** a `tax_credits` field (cents; flat or year-by-year) + apply it in every tax-computing engine **after** the federal (and/or state) tax is computed, floored at $0, mirroring how `additional_deductions` plugs into `getEffectiveDeduction`. Since each YearlyResult stores the year's tax, the marginal "Tax on Conversion" and PDF pick it up automatically. Decide: federal-only vs federal+state, and whether unused credit carries forward across years.

**Demand signal:** Gerald Shaw (mysummitadvisors.com, re: Joseph Klink, Jun 24 2026 — $300K hurricane-relief carryover credits). Also explicitly promised in the Mark Nichols thread ("considering adding Additional Deductions and Tax Credits"). The deductions half is built; this is the other half.

**Estimated effort:** **~half a day** (mirrors the additional_deductions build: field + validation + migration + one apply-after-tax helper + UI + cache bump).

---

## Explicit withdrawal-source fallback (fair baseline-vs-strategy comparison)

**The pitch:** Make the **"Roth IRA"** and **"Traditional IRA"** withdrawal-source options fall back to the other bucket the way **"Auto"** already does, instead of drawing $0 when the named bucket is empty.

**Why:** The baseline ("do nothing") client has no Roth; the strategy client (after full conversion) has no traditional IRA. So an explicit `source: 'roth'` draws the full income on the strategy side but **$0 on the baseline** (no Roth to pull) — the baseline just compounds while the strategy spends down, throwing the strategy deeply negative. `source: 'ira'` breaks it mirror-image (strategy draws $0, balloons). The comparison is only fair when **both sides fund the same income**, which is exactly what `auto` does today. Advisors reach for "Roth IRA" precisely *because* they want to showcase tax-free income — so the most intuitive choice silently produces the most misleading chart.

**What it requires:** in `resolveWithdrawalsForYear` (`lib/calculations/utils/withdrawals.ts`), have explicit `'roth'`/`'ira'` requests fall back to the other qualified bucket when the preferred one is exhausted (same Roth-first/IRA-fallback logic Auto uses, just with the advisor's preferred bucket ordered first). Applies symmetrically in `baseline.ts` + `growth-formula.ts` (+ `formula.ts`, GI engine). Bump the cache version.

**Caveat (out of scope):** this matches **gross** income, not **net spendable** — the baseline's IRA draw is taxed, so it nets less than the strategy's tax-free Roth draw. True net-income parity (gross up the baseline withdrawal) is a bigger modeling change; this same gross-vs-net imperfection already exists in `auto` today, so the fallback fix doesn't make it worse.

**Demand signal:** Gerald Shaw (mysummitadvisors.com, re: Joseph Klink, Jun 24 2026 — "Why does taking income from ROTH ruin strategy? Any income from ROTH gives negative #s"). Told to use "Auto" as the interim workaround.

**Estimated effort:** **~half a day** (fallback ordering in one util + verify symmetry across 4 engines + cache bump + tests).

---

## RMD should fund the conversion tax (from-IRA over-distributes) — ✅ DONE (Jun 28 2026, cache v64)

**SHIPPED:** Fixed in `growth-formula.ts` + `formula.ts`. The conversion tax (paid from IRA) is now withheld from the after-tax RMD first; only the shortfall (`extraPullForTax = max(0, conversionTaxFromIRA − afterTaxForcedRmd)`) is pulled as an extra distribution and re-recognized as income. The reinvested-RMD taxable inflow is reduced by the tax withheld from it (conservation). `taxesPaidFromIRA` still displays the full conversion tax (it IS paid with IRA dollars, just out of the RMD). Cache bumped 63→64. **GI engine: assessed, no change** — its conversion phase models no RMD, and its RMD-bearing phases (legacy-hold, widow) have no conversion, so the bug can't occur there. Validation via git-stash pre/post diff (`scripts/audit-rmd-fix.ts`): from_taxable + pre-RMD-age controls **byte-identical**; from_ira+RMD cases corrected. Real client **Peter Crane** age-74 totalIRAwd $174,225→$146,937, fed tax $58,681→$49,949, legacy $3.65M→$4.03M. Symmetry harnesses (growth/strategy/baseline-modes) all green ($0 zero-conversion divergence). **Still deferred:** (a) conversion re-sizing for the penalty-free-cap/gross-down branches (conversion stays conservative — correct but not bracket-maximal); (b) voluntary-withdrawal funding (v1 funds from the forced RMD only); (c) GI doesn't model RMDs during conversion at 73+ (separate latent gap). Original spec retained below for reference.

**The pitch:** When conversion tax is paid **from the IRA** and the client has an **RMD**, the engine pulls the conversion tax as a *separate* distribution **on top of** the full RMD. It should fund the conversion tax **from the RMD first** (the IRS counts any distribution — including tax withholding — toward the RMD), pulling extra only for the shortfall.

**Verified correct (the law):** Confirmed via IRS RMD FAQs + Fidelity/Schwab + Ed Slott:
1. RMDs can't be converted; RMD must be satisfied before a conversion ("first dollars out").
2. The conversion itself does NOT count toward the RMD.
3. The **gross amount of any distribution counts toward the RMD — including the portion withheld for taxes.** So money pulled to pay the conversion tax counts toward the RMD; you don't take a separate full RMD on top of it.
Advisor (Kwanza Ellis, mysummitadvisors.com, Jun 26–27 2026) was correct; our earlier reply that the tax-funding "doesn't count" was wrong.

**Proof of the bug (verified numerically):** Age 75, ~$738K IRA → RMD $30K, fixed $100K conversion, tax from IRA. Engine pulls **$30K RMD + $100K conversion + $18,513 tax = $148,513** out of the IRA. Correct should be ~**$130K** (the $18.5K tax comes out of the $30K RMD; only the excess beyond the RMD is pulled extra, with gross-up only on that excess).

**The design:**
- `extra pull = max(0, conversionTaxFromIRA − rmdCashAvailable)` where `rmdCashAvailable = effectiveIraDistribution` (the RMD/forced distribution).
- RMD ≥ conversion tax → **no extra pull**; total out = RMD + conversion; **no gross-up** on the RMD-funded portion (don't add it to `grossNonSSIncome`).
- RMD < conversion tax → pull only the shortfall, gross-up only that shortfall.
- No RMD (pre-RMD-age conversions) → **unchanged** (rmdRequired=0 → extra pull = full tax, as today).
- rmd_treatment governs the LEFTOVER RMD after the tax is funded (unchanged semantics).

**Where it lives (the hard part):** the from-IRA conversion-tax gross-up solver — the most branch-heavy code in the engine. Touches:
- `lib/calculations/scenarios/growth-formula.ts` — conversionTaxFromIRA split (~line 711-732), grossNonSSIncome (~line 809), and the gross-down/planner branches (~355-700) + penalty-free cap interaction.
- `lib/calculations/scenarios/formula.ts` — equivalent solver.
- `lib/calculations/guaranteed-income/engine.ts` — flat-rate gross-up (conversion phase).
- Bump `PRODUCT_CONFIG_VERSION` in `app/api/clients/[id]/projections/route.ts`.

**Validation plan:** guard so ONLY from_ira + RMD + conversion cases change (everything else byte-identical); run verify-growth-symmetry / verify-strategy-symmetry / verify-baseline-modes; add RMD+conversion+from_ira cases (tax<RMD → no extra pull; tax>RMD → partial; pre-RMD-age → unchanged); confirm conversion at/after RMD age + from_taxable is unaffected.

**Interim workaround (given to advisor):** set Tax Payment Source = "External (from taxable accounts)" with RMD/cash entered as the taxable balance — models the client paying the conversion tax from the RMD, no extra pull, accurate numbers today.

**Scope note:** affects only conversions at age 73+ with tax paid from the IRA. Pre-RMD-age conversions and from-taxable cases are correct already.

**Estimated effort:** **~2–3 days, medium-high risk** (money math in the hairiest solver, ×3 engines, heavy validation). Smaller scoped v1 (growth engine, tax≤RMD common case only) ≈ 1 day but leaves some from-IRA cases unfixed.

**Demand signal:** Kwanza Ellis (mysummitadvisors.com), Jun 27 2026 — "all of the tax numbers for cases where the taxes are paid from the IRA are wrong and can't be presented to clients."

### Implementation notes (precision for the build — read before starting)

**Exact anchors in `growth-formula.ts` (line numbers as of cache v63):**
- `712` `conversionTaxBeforeSplit = federalTax + stateTax` (the marginal conversion tax)
- `717` `conversionTaxFromIRA = payTaxFromIRA ? min(taxCap, conversionTaxBeforeSplit) : 0` ← the extra pull to reduce
- `722` `conversionTaxExternal` (overflow above the penalty-free cap)
- `733` `iraAfterConversion = max(0, iraAfterDistribution − conversionAmount − conversionTaxFromIRA)` ← uses the pull
- `810` `grossNonSSIncome = conversionAmount + conversionTaxFromIRA + effectiveIraDistribution + otherIncome` ← gross-up enters income HERE; must use the reduced extra-pull
- `952-953` `rmdAttributableTax` / `afterTaxForcedRmd` (existing after-tax-RMD math to reuse)
- `1068` `taxesPaidFromIRA: conversionTaxFromIRA` (display field — keep consistent)
- `351-697` the `skipGrossDown` planner / gross-down branches (optimized/partial/fixed/full) — these SIZE the conversion assuming tax is an additional distribution.

**Cache:** bump `PRODUCT_CONFIG_VERSION` in `app/api/clients/[id]/projections/route.ts` (currently **63** → 64).

**Gross-vs-net subtlety (don't use the GROSS RMD):** the RMD also owes its own tax. Cash available to fund the *conversion* tax = the **after-tax RMD** (≈ `effectiveIraDistribution − rmdAttributableTax`), not the gross RMD. So `extraPull = max(0, conversionTaxFromIRA − afterTaxRmdAvailable)`. **Ordering gotcha:** `rmdAttributableTax` is currently computed at L952, *after* the L717 split — you'll need to compute the after-tax-RMD figure earlier (before L717) or restructure, since the extra-pull decision happens at L717.

**Conversion re-sizing caveat:** for the common case (no penalty-free cap; optimized fills to a bracket; fixed is a flat $) the conversion AMOUNT is unaffected — only the tax pull / gross income / IRA balance change, so a post-split subtraction is correct. For the penalty-free-cap + gross-down branches (`skipGrossDown` paths), the conversion was sized so conv+tax fits the cap; once the RMD funds the tax there's more room, so the conversion is *conservatively small*. Decide for v1: correct the distribution/tax only (conversion may stay conservative) vs also re-size. Recommend v1 = correct distribution/tax; note the conservative sizing.

**Voluntary-withdrawal decision:** `effectiveIraDistribution = iraWithdrawal (voluntary) + forcedRmdShortfall`. Voluntary pulls also count toward the RMD and provide cash, but they're the client's chosen spending. v1 recommendation: fund the conversion tax from the **RMD portion only** (`forcedRmdShortfall`/`rmdRequired`, after-tax), NOT voluntary — Kwanza's cases have no voluntary withdrawal. Flag voluntary as a follow-up.

**Repro / test cases:**
- Synthetic: age 75, IRA $738,000 → RMD ≈ $30K, `conversion_type:'fixed_amount'` $100K, `tax_payment_source:'from_ira'`, `taxable_accounts:0`. Today: totalIRAWithdrawal ≈ $148,513. Target: ≈ $130K (no extra pull; RMD covers the ~$18.5K tax).
- Real: Peter Crane (Kwanza's, growth, age 74, $900K) and the Klink test client (`aced955f-...`).
- Harnesses: `scripts/verify-growth-symmetry.ts`, `verify-strategy-symmetry.ts`, `verify-baseline-modes.ts`. Reuse the **with/without comparison** harness pattern from the tax-credits audit (run each scenario at `from_ira` pre-fix vs post-fix; assert pre-RMD-age + from_taxable + no-RMD cases are byte-identical; assert from_ira+RMD cases drop the extra pull).

**Display fields to keep consistent after the change:** `taxesPaidFromIRA`, `taxesPaidExternally`, `totalIRAWithdrawal` (= conversion + tax-from-IRA + effectiveIraDistribution), `federalTaxOnConversions`, `federalTaxOnIRAWithdrawal`.

**Repo context:** engine is in CENTS everywhere. RMD start age 73/75 via `getClientRMDStartAge`. Run `tsc --noEmit` before commit (excludes only the pre-existing untracked `scripts/audit-athene-agility-10.ts` error). No localhost — push to Vercel; Supabase migrations need manual SQL apply (no DDL via service role).

---

## GI do-nothing baseline should take pre-income RMDs (normal income mode) — DEFERRED (validation-gated)

**The pitch:** The GI engine's do-nothing BASELINE (`runGIBaselineScenario`) only forces RMDs in the pre-income waiting/deferral phases when `gi_legacy_mode` is on. In NORMAL income mode, a 73+ client's baseline takes NO RMDs until GI income starts — so the do-nothing side dodges years of RMD tax, overstating do-nothing wealth and understating the Roth strategy's advantage. (Audit finding, June 2026. Affects GI baselines with pre-income years at 73+.)

**Why it's DEFERRED, not shipped:** Ungating the two baseline RMD blocks (waiting ~L1336, deferral ~L1693 — change `if (client.gi_legacy_mode && ...)` → `if (...)`) is a one-line-each change, BUT the deferral-phase RMD applies a **pro-rata benefit-base / death-benefit draw-down** (carrier rule, `productData.benefitBaseDrawsDown`) and lowers the eventual income-base, which then ripples through income sizing and terminal legacy. On a git-stash before/after across the 20 real GI clients this swung baseline legacy by **+$15K to +$39K for most but −$457K for Mark Aviles** — i.e. large, carrier-rule-sensitive, and direction-inconsistent. Shipping that without checking it to the dollar against carrier illustrations would violate the "validate money math" rule.

**What it requires:** validate the deferral-phase RMD + benefit-base interaction against real carrier illustrations (the Allianz 222+ / Athene Agility / Performance Elite cases already in hand — see the David Abreu legacy work). Confirm: (1) whether carriers actually draw the benefit base down pro-rata on an RMD vs let it roll up untouched (product-specific — `benefitBaseDrawsDown` must be correct per product); (2) income re-sizing after a reduced base; (3) conservation. Then ungate both blocks + bump cache.

**Already shipped (the safe half):** the GI STRATEGY conversion phase now recognizes RMDs for 73+ clients (stops illegally converting RMD dollars, taxes them marginally, routes after-tax to taxable, applies RMD-funds-conversion-tax). That half is pre-annuity (plain Traditional IRA — no benefit-base interaction), validated to small conservation-holding changes (7 affected clients, strategy-side only; baseline untouched). v64.

**Demand signal:** ~7 GI clients currently convert through age 73+ (Roy Spruyt, Daniel Rick, Mark Aviles, Laren Stover ×3, Julian Hutchins). The strategy half is fixed for them; the baseline half makes the comparison fully fair.

**Estimated effort:** ~1 day once a carrier illustration with pre-income RMDs is available to validate against; low LOC, high validation burden.

---

## "Conversions Complete" wording when conversions actually STALLED (no bracket room)

**The pitch:** Story Mode (`lib/calculations/story-generator.ts`) computes `totalConversionYears = years.filter(y => y.conversionAmount > 0).length` and headlines the last conversion year **"Conversions Complete"** with "Over N years, you converted $X to Roth." But conversions stop for **two very different reasons**: (a) the IRA is actually emptied/the goal is met, or (b) the client's forced income (SS + RMDs) grows past the target bracket ceiling, leaving **zero room** — so the optimizer converts $0 and "completes" with most of the IRA still un-converted. The copy reads as success in both cases.

**Why it confuses advisors:** lowering the target bracket makes the strategy STALL EARLIER, which the report presents as finishing FASTER. Tim Wright (re: Jim, ticket Jun 30 2026): at **24%** Jim converts $7.15M over 28 years (IRA → $1.6M); at **22%** the model says "complete in 8 years" but only $627K ever converts and the IRA balloons to **$9.05M** (RMD/SS torpedo closes the 22% room once SS starts at 67 + RMDs at 75). "Complete in 8 years" looks like the better/efficient outcome when it's actually the strategy failing to run. Correct engine math — misleading label.

**What it requires (display-only, no engine change):** distinguish the two end-states. If the final-conversion-year IRA balance is still material (e.g. > a few % of starting balance, or RMDs are now forcing distributions the conversion can't touch), say something like **"Conversions stopped — your income now fills the {target}% bracket, so there's no room left to convert (≈$X remains in the IRA and will be drawn down as RMDs)"** instead of "Conversions Complete." Optionally surface a one-liner nudge: a higher target bracket would let the strategy keep converting. Same data already on `YearlyResult` (`traditionalBalance`, `rmdAmount`, `conversionAmount`).

**Demand signal:** Tim Wright (Jun 30 2026). Latent for every high-guaranteed-income client whose target bracket is below where their SS+RMD income lands.

**Estimated effort:** ~0.5 day (Story Mode copy branch + a "stalled vs emptied" helper; no engine math).

---

## Net (after-tax) income-target withdrawals — per-scenario gross-up

**The pitch:** Section 8 withdrawals take a single GROSS dollar amount, shared across baseline and strategy. Advisors think in AFTER-TAX income ("the client needs $70K/yr to live on"). Today the same gross $70K comes out of both sides — the do-nothing IRA pull is taxable (client nets ~$54K) while the Roth pull is tax-free (nets $70K), and you can't set different amounts per scenario (source "Auto" shares the number; grossing up the baseline also over-withdraws the Roth). So the report UNDERSTATES the do-nothing depletion: in reality the client would pull MORE gross from the taxable IRA to net their target, draining it faster — which favors the Roth. Gerald Shaw (Bo Cline, Jul 2 2026): "wouldn't it be more accurate to show net rather than gross… the Baseline would draw down faster and favor the conversion if the withdrawals were after-tax?" He's right.

**What it requires:** a per-year "net income target" mode on the withdrawal schedule — the engine solves each scenario independently for the GROSS pull that nets the requested after-tax amount (baseline grosses up for the marginal tax on the IRA distribution; strategy pulls the target straight from the tax-free Roth). Needs: a toggle on the withdrawals table (Gross vs Net/after-tax), a per-scenario solver (iterate gross → tax → net like the from-IRA conversion-tax gross-up already does), and clear labeling on the PDF ("after-tax income $X"). Baseline and strategy would show DIFFERENT gross Dist IRA / Dist Roth for the same net income — that's the point.

**Demand signal:** Gerald Shaw (Jul 2 2026), and latent for every "income + legacy" client (retirees drawing living expenses from the accounts). The gross-only limitation also produced a bad support back-and-forth (my own wrong "just bump it to $85-90K" suggestion, which the shared-schedule breaks).

**Estimated effort:** ~1.5–2 days (per-scenario net→gross solver reusing the existing gross-up iteration, a schedule toggle, PDF/label updates). Display of gross withdrawals is now correct (Dist IRA/Dist Roth fix, Jul 2 2026) — this builds the net mode on top.

---

## Per-spouse IRA modeling & dual conversion timelines (MFJ)

**The pitch:** A married couple often wants *each spouse's* IRA fully converted by *that spouse's* own deadline — e.g., husband (66, $2.4M) done by his age 75, wife (60, $3.6M) done by her age 75, ~6 years apart. Today the app models the household as a **single combined `qualified_account_value`** on **one** conversion timeline (`start_age → end_age`) with RMDs off a **single** primary birth year. There's no per-spouse IRA bucket, no per-spouse RMD age, and no way to set two different conversion completion deadlines. (Surfaced by Dan Fisher, July 2026.)

**Today's workaround:** Model as one MFJ household with the combined IRA and pace the conversion with a **fixed annual amount** sized to finish by the later deadline (taxes joint anyway, so this is actually *more* tax-accurate than running two separate single illustrations, which miss joint-bracket stacking in overlap years). Cannot show the two distinct per-spouse glidepaths or per-spouse RMD timing.

**Requires:** second IRA balance + second RMD birth year + per-bucket conversion schedule; joint tax stays combined. Non-trivial — touches client schema, both growth + standard engines, and the input UI.

**Demand:** ≥1 advisor (Dan Fisher) with a large ($6M) case; likely recurring for age-gap couples.

**Effort:** **~1–2 weeks** (schema + dual-bucket conversion/RMD loop + UI).

---

## Per-year custom conversion schedule (enter each year's amount)

**The pitch:** Advisors want to type a **different Roth conversion amount for each year** instead of the four current modes (Optimized = fill-to-bracket, Fixed = same $ every year, Partial = optimized up to a total, Full = dump year one). Real plans vary the amount year to year — e.g., delay year 1, convert up to the carrier's penalty-free limit in year 2, then adjust remaining years to the client's actual tax situation. (Surfaced by Lori @mtwentyone.com, July 2026; same underlying need Dan Fisher hit.)

**Related engine gap found while investigating — NOW FIXED (pending deploy):** the Athene Performance Elite Plus "cumulative" penalty-free rule (10% yr1 → **20% yr2 if yr1 skipped**) was **not modeled** — `config.withdrawals.cumulative_withdrawal` / `cumulative_percent` were read by nothing in `lib/calculations/`. Implemented July 2026: new `getEffectiveCumulativePenaltyFree` resolver + a `penaltyFreeCarryPct` carry-forward in `growth-formula.ts` that feeds both the tax cap and the outflow cap. Test: `scripts/test-cumulative-penalty-free.ts` (year-2 room 10%→20%, byte-identical when the cap toggle is off, audit suite green). The bigger per-year-schedule ask below is still open.

**Today's partial workaround:** "Defer conversion 1 year" + "Fixed Amount" gives a delayed, *flat* conversion from year 2 on — but no per-year variation.

**Requires:** a per-year conversion-amount input (array, like the existing voluntary-withdrawals array) threaded through both engines; optionally wire the cumulative penalty-free config into the cap so the auto-modes respect 10%→20%.

**Demand:** ≥2 advisors (Lori, Dan Fisher). Recurring conversion-flexibility theme.

**Effort:** **~1 week** for the per-year input; **+1–2 days** to wire cumulative penalty-free into the cap.

---

## Chained-bonus multi-annuity ("bonus stacking") + LTC bonus offset — Dr. Sunil Patel

**The pitch:** Model **two annuities at once** and the money flowing between them. Premium goes into annuity A (Athene Performance Elite 10 Plus, 24–26% premium bonus). Each year the client takes A's **10% penalty-free withdrawal** and moves it to annuity B (North American), where it counts as **new premium and earns B's 25% bonus again**. Repeat ~3 years. Optionally the A→B transfer is done **as a Roth conversion**, so B is a Roth annuity and B's bonus offsets the conversion tax. Third leg: pull a lump from A (or A+B) **before** converting to fund an **asset-based LTC policy** that pays a 25% bonus, amortized ~1/10 per year as cash to help pay conversion taxes.

**His numbers (write-up, verified):** 742,000 × 24% = 920,080. Withdraw 10%/yr, ~0.958% annual rider fee, **no growth**: 92,008 / 82,014 / 73,105 = 247,127 transferred; 25% NA bonus on each = 61,782; total 308,909 (matches his 308,900). Wants 3–9%/yr growth added on top.

**What already exists:** the 10%/yr transfer cap (`respect_penalty_free_limit` + `penalty_free_percent`), rider fees, state bonus overrides, surrender schedules, the mirrored-Roth-annuity concept with `anniversaryBonusFollowsConversion`, and the AUM split as the architectural precedent for a second bucket.

**What's missing:** a client can only have ONE product (`carrier_name` / `product_name` / `bonus_percent` / `surrender_schedule` are scalar on `Client`). No bonus-on-new-premium-added-mid-contract (all bonus logic is at-issue or anniversary-on-balance). No LTC concept anywhere in the codebase. Report/PDF/chat ui-map all assume one annuity.

**⚠️ Blocking engine gap this strategy sits directly on top of:** `vesting_years` / `vesting_schedule` are validated in `lib/products/validators.ts` but **consumed by no engine** — the full premium bonus is credited at issue and withdrawals are never haircut for unvested bonus (same root cause as [surrender-value bonus recapture](#)). Athene PE 10 Plus vests its bonus over the 10-year charge period, so pulling 10%/yr in **years 1–3** — exactly this strategy — is where recapture bites hardest. Building bonus-stacking on today's engine would overstate the result three times over. **Vesting/recapture must be modeled first or this feature illustrates money that isn't there.**

**Compliance note:** the pitch's headline ("they literally paid nothing out of their pocket for long-term care") would render into a client-facing PDF over our name. LTC leverage is underwritten (age/health/gender), not a flat 25%, and funding LTC from qualified money is a fully taxable distribution plus a surrender charge above the 10% free amount.

**Demand:** 1 advisor (Dr. Sunil Patel, 702-813-3545). Leg 1 (second annuity + chained bonus) generalizes to any FIA advisor and overlaps [Partial Annuity Deposit](#partial-annuity-deposit-split-ira-annuity--remaining-tax-deferred-ira). Leg 3 (LTC) is bespoke.

**Effort:** vesting/recapture prerequisite **~3–5 days**; second-annuity bucket **~2–3 weeks** (schema + engine + resolver + form + report/PDF + tests + golden re-lock); LTC leg **~1–1.5 weeks** once the product mechanics are pinned down.

---

## Multi-annuity income ladder / cash-flow roadmap (income stacking)

**The pitch:** Advisors (ShieldFirst/Jim Billington) build hand-drawn "retirement roadmaps" that stack MULTIPLE annuities into a guaranteed monthly-income floor — e.g. $2M Midland ($12.5k/mo life) + $1.5M Corebridge ($9.8k/mo life) + American National ($9.5k/mo for 5yr, period-certain) + $1M North American ($6.5k/mo life) + pension + SS, each turning on at a different date, building a running ~$36–46k/mo income timeline. The app can't represent this: **one product per client** (`custom_product_id` singular), **one `income_start_age`**, GI engine is **lifetime roll-up only (no period-certain / fixed-term)**, and there's no month-by-month combined cash-flow timeline view. The one slice we DO handle is the accumulation-to-Roth piece (grow $1M tax-free to replace the income-annuity capital).

**Requires:** multiple products per client with independent premiums/start-dates/payout types (lifetime AND period-certain), plus a combined income-cash-flow timeline artifact. Large — a new "income stack" model + view, distinct from the Roth-conversion engine.

**Demand:** ShieldFirst (Rick Eason) roadmaps; Jim Billington. Recurring for income-planning advisors.

**Effort:** **Multi-week / new module.** Not an extension of the conversion engine.

---

## Per-year credited-rate schedule (laddered / staggered-term crediting)

**The pitch:** Let an advisor enter a **different credited rate for each contract year** instead of one flat `rate_of_return` (plus the existing `post_contract_rate` for the renewal period). Surfaced by the North American Secure Horizon Accelerator, whose headline **Performance Strategy Ladder** splits premium into five 20% buckets on staggered 1-, 2-, 3-, 4- and 5-year terms. Each bucket rolls into a new 5-year term at its first term end, then into whatever length fills out the 10-year ladder period. Because only some buckets are at a term end in any given year, the carrier illustrates a lumpy year-by-year rate — 1.00%, 4.90%, 4.26% ... 15.66% in year 10, then alternating **0% / 25.30%** once everything converts to the 2-year point-to-point. Advisors want to type those numbers in and see them come back. (Surfaced August 2026 via the Secure Horizon Accelerator community-product request.)

**⚠️ THE ENGINE HALF IS ALREADY BUILT — this entry is now UI-only.** PR #3 (`5a46b2b`, Aug 7 2026) shipped a product-scoped `config.rate_schedule`: an array of decimal annual returns that overrides the flat rate for the annuity + Roth buckets. `getEffectiveRateSchedule()` / `rateFromSchedule()` in `product-resolver.ts`, consumed by `growth-formula.ts` (strategy) and `baseline.ts` (do-nothing) so BOTH sides ride the same path and the comparison still isolates the tax decision. Already in production on **Delaware Life Momentum Growth** (30-yr schedule). Related fix `54b3728`: the key was missing from `productConfigSchema`, so Zod silently stripped it on every product save — scheduled products reverted to flat-rate crediting with no error.

**What is STILL missing: any way for an advisor to enter one.** `rate_schedule` is backend-only — set by seed script, with no form field, no paste-a-column-of-rates input, and no display of the schedule in the report/PDF. In practice that means an engineer has to hand-seed a product for every carrier illustration an advisor wants to reproduce, which doesn't scale past a handful of bespoke products.

**Today's workaround:** for products without a seeded schedule, a single contract rate + `post_contract_rate` for the post-surrender years. Compounded totals track fine if the assumed average is right — the multi-year trajectory that actually drives a Roth conversion decision is unaffected — but the annual shape is smoothed. Measured on Secure Horizon: years 10/20/30 land within ~1% of the carrier, while year 4 runs **+15.6%** and year 16 **−11.4%**. Documented in both Secure Horizon community-product descriptions.

**Requires:** a schedule input on the product form (ideally paste-a-column, since advisors are copying an illustration table), validation feedback, and surfacing the per-year rates in the report/PDF so the client-facing output shows what was assumed. Engine work: none.

**Demand:** 1 advisor so far, but it generalizes — staggered-term / laddered crediting is a growing FIA design (this is marketed as "first-of-its-kind" but competitors will copy it), and the same input would let any advisor paste a carrier illustration's actual year-by-year rates for any product.

**Effort:** **~1-2 days** for the product-form input (engine already done); +1 day to surface the schedule in the report/PDF.


---

## AUM fee should be separable from the conversion decision (and apply to the Roth) — SHIPPED (v82, Oct 5 2026)

**SHIPPED as `advisory_fee_percent` + `advisory_fee_in_baseline`** (`lib/calculations/utils/advisory-fee.ts`, migration `20261005140000_clients_advisory_fee.sql`, `PRODUCT_CONFIG_VERSION` 82). The fee is charged on the account balances (Traditional + Roth + taxable) at end of year, on BOTH sides by default, with no tax effect. Growth + standard engines and the shared baseline; the GI engine is excluded on both sides so it stays symmetric. Locked by `lib/calculations/__tests__/audit/advisory-fee.test.ts` (156 checks) and verified additive: 452 scenarios x 30 years = 27,120 rows diffed against the prior revision, 0 changed.

**One finding worth carrying forward:** a symmetric fee does NOT simply cancel out of the comparison — it usually SHRINKS the conversion's net-legacy advantage. A fee taken from a Traditional IRA is effectively paid with pre-tax dollars (heirs were only keeping 1 − heir_rate of that balance, so the IRS absorbs part of every fee dollar), while a fee taken from a Roth is paid with dollars the family fully owns. Measured at heir tax 24% on a $2M IRA, the advantage went $160,643 (no fee) → $16,278 (1%) → −$24,264 (1.5%). At heir tax 0% the direction reverses (the baseline just pays more fee dollars because it holds more assets), so the curve is U-shaped in between. This is real economics the advisor should see, and it is documented in the audit test so nobody "smooths" it later.

**FOLLOW-UP SHIPPED (v83, same day): `aum_destination`.** The fee alone wasn't the whole ask. "Move the money to AUM" means the money IS Roth converted and the advisory account is just where it's managed instead of an annuity — but `aum_allocation_percent` only ever meant "pull it out into a TAXABLE brokerage", so at 100% nothing converted and the report read "No Roth conversion this scenario". `aum_destination` ('taxable' default | 'roth') fixes that: under 'roth' the IRA is NOT split, the whole balance runs through the normal bracket/IRMAA-aware conversion engine, and the allocation becomes the share of each conversion landing in a managed Roth sleeve at `aum_growth_rate`. Measured: $7,884,945 net legacy vs $6,805,079 for the brokerage on the same $2M client — $1,079,866 more, and the heirs get a Roth. Locked by `audit/aum-destination.test.ts` (106 checks), including the coherence property that 100% managed at the annuity rate is identical to no allocation at all.

**Still deferred:**
- **A bill-only-on-the-converted-money scope.** Shipped scope is all three buckets, which is what makes the two sides symmetric at ANY conversion percentage. A "fee on the Roth only" variant would need the baseline to know the strategy's year-by-year conversion schedule to stay honest — otherwise a 50%-converted strategy pays fee on half its assets while the baseline pays on all of them, biasing the other way.
- **An exclude-the-annuity scope.** With an FIA, charging the advisory fee on the annuity AV sits on top of the carrier's rider fee. Defaults to 0 so nobody is surprised, and the field help says to leave it at 0 for annuity money you don't bill on — but there's no switch for "bill on the non-annuity sleeve only".
- **The guaranteed-income engine.** It carries its own baseline (`guaranteed-income/engine.ts`), so wiring the fee there means two more insertion points across its 4-phase model. Excluded on both sides today, which is symmetric; the client form hides the field for GI products so it can't be set silently.

**Original write-up below.**

**The pitch:** An advisor who converts a client to a Roth still manages that money and still bills on it — and Roth is the *better* AUM story, because the balance is never drawn down by RMDs, so it compounds instead of shrinking. Today the software can't express that. `aum_allocation_percent` is one control doing two unrelated jobs: it decides **what I charge a fee on** AND **what stays out of the conversion**. Set it to 100% and nothing converts at all.

**Why the current model is economically dominated:** `lib/calculations/scenarios/aum.ts` pulls the AUM slice **out of the IRA**, taxes it at ordinary rates, lands it in a **taxable** brokerage, then applies a fee plus a dividend drag plus a cap-gains turnover drag every year after. Converting the same slice costs the **identical** ordinary-income tax at the moment of transfer and lands it in a Roth with no ongoing drag and no RMDs. Same tax in, strictly better account after. Measured on a $2M IRA, MFJ, 6% growth, 24% ceiling, tax from the IRA, to age 95: **AUM 0% → $9,363,057** net legacy vs **AUM 40% → $7,925,866** — routing 40% to the managed brokerage costs **$1,437,191**. The brokerage's only win is step-up in basis for heirs, nowhere near enough to cover 30 years of drag.

**What it requires:**
- Split the one control in two: *how much converts* (exists) and *what the fee applies to* (new). The fee becomes a property of balances rather than of a carve-out bucket, so it can sit on the Roth after conversion.
- **A baseline-symmetry switch — "would you manage this money if they don't convert?", defaulting to YES.** This is the part that decides whether the comparison is honest. `runAumOverlay` runs on the strategy side only; the baseline comes from `runGrowthSimulation(baselineSimInput).baseline` and never gets an AUM bucket. That is correct today (the AUM slice is money that left the IRA, which only happens in the strategy), but the moment a fee can apply to a Roth the asymmetry becomes a real bias: a fee-paying Roth measured against a fee-free do-nothing IRA invents a ~1%/yr penalty the baseline never pays, which compounds badly over 30 years. Default the fee to BOTH sides; let the advisor switch to strategy-only when they genuinely wouldn't manage the money otherwise (different custodian). With the fee on both sides the conversion still wins for the original reason — same tax in, no ongoing drag — the fee simply stops distorting the comparison.
- Keep `aum_allocation_percent` working unchanged for the 30 clients already using it (6 at 100%), so this is additive rather than a migration of live scenarios.

**Demand signal:** raised by the user directly (Oct 2 2026, "logically — is it possible to manage money in a roth?"; Oct 5, "there is a strong case for the aum allocation to also be converted in a roth right?"). Adjacent to Joshua Williamson's AUM/IRMAA ticket `58eb5e9d`, which exposed how little the two engines know about each other. 30 of 1,067 clients use AUM today — small blast radius, but those advisors are getting the worse of two options without being told.

**Estimated effort:** **2-3 days.** The fee arithmetic is trivial; the cost is everything around it — new columns + migration, the fee applied inside the growth/standard/GI scenarios rather than only in `aum.ts`, 11 engine files and ~22 UI/report surfaces referencing `aum_`, a `PRODUCT_CONFIG_VERSION` bump (engine change ⇒ every projection recomputes), and re-locking the golden fixtures plus the 1,000-client real-data sweep. The baseline-symmetry switch is the part to get right, not the part that takes the time.

---

## combineRothAndAum silently drops 5 report fields for AUM clients

**The pitch:** `combineRothAndAum` in `app/api/clients/[id]/projections/route.ts` rebuilds every strategy row field-by-field from a hand-written list. Any `YearlyResult` field added since that list was written is dropped the moment `aum_allocation_percent > 0`, with no error — the column just shows blank or $0 for those clients. Found while verifying the advisory fee (whose own field was the 6th casualty; that one is fixed).

**Currently dropped** (measured on an FIA client, age 65, MFJ, with capital-gains and qualified-dividend income rows and a tax credit):

| Field | Why it matters |
|---|---|
| `preferentialIncome` | v81 capital-gains feature. An AUM client with Capital Gains / Qualified Dividends rows sees $0 in that column. |
| `ltcgTax` | Same feature. The tax IS charged (it rides inside `federalTax`, so totals are right) — only the breakdown is blank. |
| `seniorBonusDeduction` | The OBBA senior deduction is applied inside `computeTaxableIncomeWithSS` but excluded from `standardDeduction`, so it must be surfaced separately or the report's **AGI − Deduction ≠ Taxable Income** for 65+ AUM clients. |
| `federalTaxOnIRAWithdrawal` | Non-zero in 6 of 30 years on the test client. |
| `taxesPaidExternally` | Pairs with `taxesPaidFromIRA`, which IS carried — so the pair doesn't reconcile. |

**What it requires:** add the five fields to the combine (mirroring how `advisoryFee` was added), plus a `PRODUCT_CONFIG_VERSION` bump to invalidate cached projections. **Display-only — no balance, tax total or legacy figure moves.** Then re-lock the fixtures.

**Better than patching the list again:** make the function fail loudly instead. Either spread the Roth row first (`{ ...r, ...overrides }`) so new fields carry by default and only summed fields are named, or add an audit check that asserts every populated field the growth engine emits appears in the combined row. Otherwise this recurs with the next field anyone adds — it has now happened at least twice (v80/v81 fields, then the advisory fee).

**Demand signal:** no advisor has reported it, which is itself the problem — it's a quiet wrong number, not a visible break. 30 of 1,067 clients use AUM.

**Estimated effort:** **1-2 hours** for the five fields + version bump + fixture re-lock. Half a day if the spread-based rewrite and the audit guard are done properly, which is the version worth doing.

---

## Two published community products can describe the same carrier contract

**The pitch:** Nothing stops the Community library holding two published entries for the same carrier product with different numbers, and nothing records which rate sheet an entry came from or when. Advisors pick whichever one they find first and get a different illustration depending on the coin flip.

**Live example (Bo Lee, ticket Oct 21 2026).** Two published entries, both created 2026-06-15, both carrying `carrier_product_name: "Performance Elite 10 Plus"`:

- "Athene Performance Elite 10" — 26% bonus, 11-year surrender `[12,12,12,11,10,9,8,7,6,4,0]`, vesting 11 yrs, overrides 24/20. Built `source=manual`. **13 advisor copies.**
- "Performance Elite 10 Plus" — 22% bonus, 10-year surrender `[12,12,12,11,10,9,8,7,6,4]`, vesting 10 yrs, overrides 20/19. Built `source=ai_document`. **12 advisor copies.**

They disagree on the bonus by 4 points AND on the surrender period by a year, which also moves the rider-fee duration and the post-contract rate switch.

**Correction after checking Athene's own brochure (AN1299-10):** the 11-entry schedule with a trailing `0` is NOT an off-by-one, as first assumed — Athene publishes withdrawal charges for years 1 through "11+" with the last at 0%, so the 11-row shape is right and the 10-row entry is the odd one.

**And the labelling is worse than a duplicate.** Elite 10 and Elite 10 Plus are genuinely different contracts — the brochure lists "Increased Premium Bonus" and "Additional Free Withdrawals" as what Plus adds, and third-party reviews consistently describe the ~0.95% rider charge as the Plus feature. BOTH our entries carry `annual_rider_fee: 0.95` and `carrier_product_name: "Performance Elite 10 Plus"`. So the entry an advisor picks when they want the base Elite 10 is configured as the Plus: wrong bonus AND a rider fee that may not belong to their contract. On Bo's client that is a $22,750 overstated bonus and $85,834 of rider fee across 10 years.

**Why it surfaced as a different bug:** Bo reported it as "Georgia defaults to 26% when the current GA bonus is 22%". There is no GA override in either entry — GA correctly falls back to the base — and 22% is simply the *other* entry's national base. The state-override mechanism is working exactly as designed; the data is the problem. Confirming the right rate still needs the carrier's rate sheet.

**What it requires:**
- A uniqueness guard on publish: warn (or block) when an entry's `carrier_name` + `carrier_product_name` already matches a published product, and offer to supersede it rather than sit alongside it.
- A `rate_sheet_date` and `rate_sheet_source` on community products, shown in the picker. These were seeded in June and are four months stale with no way to tell from the UI.
- A way to reconcile and retire a duplicate without orphaning the advisor copies already adopted from it (25 here).
- Prefer `source=ai_document` over `source=manual` when they conflict, or at least surface which is which.

**Demand signal:** one ticket so far, but 110 clients sit on Elite 10 copies across 17 states, and the bonus actually used is hand-edited all over the place (Arkansas alone shows 26/20/21/25/23 against a table that has no AR override). That spread suggests advisors already don't trust the defaults and are typing in their own — which works, but means the library is not doing its job.

**Estimated effort:** **half a day** for the publish-time duplicate warning and the rate-sheet date fields. The reconcile-and-retire path is a day or two more, mostly deciding what happens to copies already adopted.

---

## State bonus overrides can't express an issue-age band, and vesting is stored but ignored

**The pitch:** Two schema gaps that between them make it impossible to encode a carrier's real premium-bonus rules, found while correcting Athene Performance Elite 10 (Bo Lee, Oct 21 2026).

**1. `bonus_overrides` is `Record<string, number>` — one bonus per state.** Athene's current Performance Elite 10 bonus in Florida is 22% for issue ages 0-64 and **13% for ages 65-78**. There is no way to express that. The same wall was hit seeding Knighthead Chartline Bonus 10, whose bonus is 20% for issue ages 0-75 and 10% for 76-80 — the seed script's own comment says "the engine has no age-banded bonus, so an advisor with a 76-80 client must change the bonus on the client form." It is a recurring carrier pattern, not an edge case.

**2. The Premium Bonus Vesting / recapture schedule is stored and never read.** `vesting_overrides` exists in `StateAvailabilityConfig` and the client form explicitly surfaces it as "noted, not modeled". Confirmed: nothing under `lib/calculations` references it. Athene publishes four vesting charts by state group (Chart A for most states incl. GA: `0,0,0,0,0,0,20,40,60,80,100`; CA's Chart D: `10,20,...,100`), and none of it changes a projection. Same root gap that has [[project-sunil-patel-bonus-stacking]] blocked and that makes the surrender-value display overstate every high-bonus FIA ([[project-surrender-value-bonus-recapture]]).

**What it requires:**
- Bonus overrides keyed by state AND issue-age band: `Record<state, number | Array<{minAge, maxAge, percent}>>`, resolved against the client's age at issue. Backwards compatible if a bare number keeps meaning "all ages".
- Either model bonus vesting/recapture in the engine, or stop storing the charts so nobody believes they do something.

**Why it bit:** the Athene entries had to ship with their state overrides **removed** rather than corrected. The old table put 19 states at 24% against a 26% base; against the real 22% base that would make those states richer than most states, and the true reductions are far larger (Florida 13% vs 22%). A table that silently asserts wrong numbers is worse than no table plus a warning — so the correction names the affected states in the description and tells the advisor to set the field by hand. That is a workaround for a schema gap, not a fix.

**Demand signal:** two carriers so far (Athene, Knighthead) both with age-banded bonuses; one advisor ticket; 26 clients across 9 advisors currently carrying bonuses in states where Athene's 9/25/2026 rates say the bonus is unavailable.

**Estimated effort:** **1-2 days** for age-banded overrides including the resolver, the form's state/age notice and a migration of existing configs. Vesting in the engine is a separate, larger piece — see the Sunil Patel entry.

---

## Supabase capacity + client churn (production outage, Oct 5 2026)

**The pitch:** Production went down for roughly 90 minutes. Every advisor saw the app load but no data and no login — Cloudflare 522 on both REST and auth. The dashboard read **STATUS: Unhealthy, COMPUTE: Nano, RAM 83%, Conns Unavailable**: the connection pool was exhausted on the smallest compute tier Supabase sells, carrying 50,424 requests in 24 hours plus the projection engine, PDF generation and Whisper transcription. A project restart cleared it; nothing about the capacity changed, so it can recur.

**Two separate causes, both worth fixing:**

1. **Under-provisioned compute.** `t4g.nano` is 0.5 GB RAM. RAM sat at 83% *before* the failure. Upgrade to Small (2 GB) — Settings → Compute and Disk. Not a code change; it is the immediate fix and it is scheduled for the overnight window.

2. **Client churn in the API layer.** `createAdminClient()` (`lib/supabase/admin.ts`) calls `createClient()` fresh on every invocation with no memoisation, and is called from **51 sites across `app/api/`**. `lib/supabase/server.ts` likewise builds a new `createServerClient` per request (correct there — it is request-scoped and carries cookies — but the admin client has no such constraint). Three of the admin call sites sit **inside `after()` callbacks**, which run past the HTTP response and therefore hold their client beyond the request lifetime. Combined with the long-running routes — `sales-calls` `maxDuration = 120`, `generate-pdf` / `generate-story-pdf` / `chat` at 60, `products/research` at 90 — a handful of concurrent exports or one transcription can pin connections for minutes. That is the shape of what fell over.

**What it requires:** memoise the admin client behind a module-level singleton (the pattern already used by `getOpenAI()` in `lib/sales-calls/transcribe.ts`), since the service-role client is stateless and configured with `autoRefreshToken: false, persistSession: false` — there is no per-request state to leak. Then audit the `after()` call sites so background work does not outlive its client. Note the app talks to Supabase over **supabase-js REST, not a direct `pg` connection**, so this is HTTP connection churn against the API gateway rather than a Postgres pool leak — the fix is about not constructing 51 clients per request path, not about pgBouncer.

**Demand signal:** a live production outage on Oct 5 2026 affecting every advisor, surfaced by a user report ("someone said the site is down"). 406 API Gateway errors clustered in the failure window. The restart is a 60-second mitigation that will be needed again until both halves are done.

**Estimated effort:** compute upgrade **minutes** (dashboard, scheduled overnight); client memoisation + `after()` audit **half a day** including tests.

---

## Guardrail: warn when the strategy converts $0

**The pitch:** An advisor can build a complete scenario, hit Calculate, and get a strategy column that converted **nothing** — with no warning anywhere. The report renders normally; baseline and strategy are identical; it just looks broken.

**How it happens:** `Max Tax Rate` is a dropdown whose **first** option is `0% (fill to standard deduction only)`. Pick it on a client whose ordinary income already exceeds the standard deduction and the optimizer has zero headroom every year, so `conversionAmount === 0` for the whole projection. Nothing in `components/report/` checks for this.

**What it requires:** a dashboard notice when `conversion_type` is a converting type (`optimized_amount` / `fixed_amount` / `partial_amount` / `full_conversion`) but `sum(conversionAmount) === 0`, naming the likely cause (bracket ceiling below current income, deferral past end age, zero balance). Cheap — one derived check plus a notice component alongside `tax-funding-notice.tsx`.

**Demand signal:** Airinhos Serradas (ticket Sep 11 2026, "Please look at PDF", filed **critical / unable to model scenario**). His Max Tax Rate was `0` against $104,600 of dividend income — the engine correctly converted $0 and he read it as the software failing. He was 1 day into his trial.

**Estimated effort:** **half a day.**

---

## New York City (and other local) income tax

**The pitch:** NYC residents pay city income tax on top of NY State — roughly 3.9% at the top. We model state tax only (`lib/data/state-brackets.ts`), so an NYC conversion illustration understates the real cost by about a sixth. Same gap applies to Yonkers, and to local income taxes in OH / PA / MD / MI / IN / KY.

**Today's workaround:** the `State Tax Rate` field is an override that replaces the progressive state brackets with a **flat** rate, so an advisor can type a blended state+city figure (NY 6.85% + NYC 3.876% ≈ 10.7%). It is a real workaround, but it flattens the progression, so low-income years are overtaxed and the advisor has to compute the blend themselves.

**What it requires:** an optional locality field with its own bracket table, applied alongside state tax and broken out on the report. The engine already threads `stateTax` per year, so the plumbing is mostly display.

**Demand signal:** Airinhos Serradas (ticket Sep 11 2026) — NYC client, explicitly asked to see "Federal Tax, NY State Tax, NY City Tax" as separate numbers.

**Estimated effort:** **2–3 days** for NYC/Yonkers; longer if we generalise to every locality.

---

## ~~Escalating income entries (growth % on the Recurring bulk-fill)~~ — SHIPPED 2026-09-25

**The pitch:** The `Recurring` button on the Non-SSI Income table fills the **same** annual amount from a start age to an end age (`components/clients/income-table.tsx`). Real income streams grow — dividends, rent, COLA'd pensions. Today the advisor either accepts a flat figure for 25 years or types every row by hand.

**What it requires:** one `Annual increase %` input on the recurring panel, compounded per row on apply. Rows stay individually editable afterwards, so nothing about the data model changes.

**Demand signal:** Airinhos Serradas (ticket Sep 11 2026) — "$105K in dividends annually which keep increasing annually". He entered 34 flat rows.

**Estimated effort:** **half a day.**

---

## Blended conversion-tax funding (part from IRA, part from taxable)

**The pitch:** `tax_payment_source` is binary — `from_taxable` or `from_ira`. Advisors with clients who intend to split the bill ("some non-qualified cash, some withheld from the IRA") can only illustrate the two extremes and eyeball the middle.

**Related:** see the known limitation that `payTaxFromIRA` is a boolean gate rather than a drawdown — any taxable balance ≥$1 funds unlimited conversion tax externally.

**What it requires:** a percentage split, threaded through the four engine sites that branch on `payTaxFromIRA`, plus baseline accounting so the taxable bucket is debited for exactly its share.

**Demand signal:** Airinhos Serradas (ticket Sep 11 2026) — "may be a blend of Non-Q $$ and Directly from SEP-IRA, need to model both." Modelling them separately answers the immediate need; a true blend does not exist. Ruth Barrios (ticket 3ac55b02, Nov 12 2026) — client Will Clark, $250K taxable vs $1.85M lifetime conversion tax at a 35% ceiling: the whole strategy flipped to IRA-funded and she read it as a bug ("tax is being withdrawn from the IRA instead of the nonqualified accounts"). Spending the $250K first, then the IRA, is what she expected.

**Estimated effort:** **2–3 days.**

---

## Conversion window — a hard start AND end date, with the bracket derived

**The pitch:** Advisors work to real deadlines: finish before RMDs start, before a
spouse's likely death changes the filing status, before a tax law sunsets. Today
they can only say "start in N years" — there is no way to say "and be done by
2031". The question they actually want answered is *"I have until this date, what
does it cost me?"*, and we can't answer it at all.

**Today:** `years_to_defer_conversion` sets a start; conversions then run until
the projection ends. Both non-GI engines already have the gate — it's just wired
to the wrong thing:

```ts
const conversionEndAge = client.end_age ?? 100;   // growth-formula.ts:198, formula.ts:104
age >= conversionStartAge && age <= conversionEndAge   // the gate already exists
```

The GI engine already implements the whole idea and is the model to copy —
`conversionEndAge = clientAge + conversionYears - 1` plus
`fixedAnnualConversion = traditionalBalance / conversionYears`. One flaw to fix
rather than inherit: it divides the OPENING balance once, so growth during the
window leaves a stub. Re-solve annually on the remaining balance ÷ remaining years.

**Don't derive a bracket ceiling — spread, and report the bracket.** A ceiling
converts as fast as the bracket allows, and with seven brackets to choose from it
overshoots the date. Measured on Kumar ($920K, age 61, "empty within 10 years"):

| approach | result |
|---|---|
| cheapest ceiling that makes the deadline (24%) | finishes in **5** years, delta $7,009,155 |
| even spread solved onto the deadline ($133,446/yr) | finishes in **10** years, peak bracket 24%, delta **$7,412,483** |

Same peak bracket, lands on the date, **$403,328 better**. Overshooting pulls
conversions forward at the same top rate for no benefit.

**What it requires:**
- A third `constraint_type` value alongside `bracket_ceiling` / `irmaa_threshold`
  (the two dead values were retired 2026-06-05, so the enum is already curated).
  Mutually exclusive with the IRMAA tier cap — you can't hold a date, a bracket
  and a tier at once.
- Start + end year inputs; engine spreads to land exactly on the end year.
- **Max Tax Rate becomes an OUTPUT.** Disabled in the form reading "Set by the
  conversion window", with the derived single number — "requires the 24% bracket"
  — shown on the report where results live. It cannot appear at selection time:
  the projection has to run first.
- Staleness is already solved — projections are cached against `input_hash`
  (projections route, written line 335, matched line 551). Show the derived
  bracket in the form only while the stored projection matches current inputs;
  otherwise "recalculate to update". The required bracket moves with income,
  filing status and growth rate, so a stale number would quietly mislead.
- **Do not compute it client-side.** Parts of `lib/calculations` already run in
  the browser, but deriving it in the form means duplicating the server dispatch
  (three engines plus AUM / QLAC / held-back-IRA overlays). Drift would show the
  form saying 24% and the report saying 32%.

**Guardrail that makes it responsible:** always report what the deadline costs —
"finishing by 2036 needs the 24% bracket and leaves $402,000 less than filling to
22% and taking until 2042." Both numbers are already in hand. Every case we've
measured says a date-driven conversion usually loses: on Jain, 37% destroyed
$1.2M vs doing nothing; on Kumar, a 22% ceiling beat 24%, 32% and 35% outright.
Without the comparison this is a footgun.

**Demand signal:** Airinhos Serradas (ticket 5feed754, Sep 2026) asked three
separate ways — in his narrative ("a conversion to be done over a set number of
years, capped by a set number of years"), point 3 ("a set hard and fast target
date of conversion"), and point 8 ("a set conversion number of years from 2026 to
2031 … and the tax implications of that conversion"). His client's window is
driven by RMDs starting in 2032. Generalises well beyond him.

**Estimated effort:** **2-3 days** — the window gate itself is small (the
condition exists), the spread solve and the derived-bracket plumbing to the form
and report are the bulk.

---

## IRA after-tax basis (Form 8606) + pro-rata rule

**The pitch:** Clients who made nondeductible IRA contributions, or rolled after-tax 401(k) money into an IRA, have **basis**: dollars already taxed that come out tax-free. We treat the whole IRA as pre-tax, so for those clients we **overstate the tax** on every conversion, RMD and withdrawal, which makes conversions look more expensive than they are.

**How the rule works:** the pro-rata rule means you can't convert only the basis. Each dollar out is tax-free in the ratio basis ÷ total Traditional/SEP/SIMPLE IRA balance (aggregated across all IRAs as of Dec 31; 401(k)s excluded). Example: $50K basis in a $500K IRA → 10% of each conversion/RMD is tax-free; converting $100K is $90K taxable. Basis is used up proportionally as money comes out.

**Today:** not modeled at all. No basis/8606 field exists anywhere in `lib/`, `app/` or `components/` (checked Oct 23 2026).

**What it requires:**
- One client input: "After-tax IRA basis (Form 8606, line 14)", default $0.
- Engine: each year, exclude `distribution × (remaining basis ÷ year-end IRA balance + distributions)` from taxable income for conversions, RMDs and withdrawals; reduce remaining basis by the excluded amount. Must land in all three engines (`formula.ts`, `growth-formula.ts`, GI) plus the taxable-income/MAGI paths (IRMAA, SS taxation).
- Baseline and strategy both get the same basis so the comparison stays fair; a conversion just uses it up faster.
- Audit-suite cases: $0 basis is a no-op (golden fixtures unchanged), and conservation (total excluded = starting basis when the IRA is fully drained).
- Out of scope for v1: the 401(k) "backdoor" aggregation nuance (rolling pre-tax money into a 401(k) to isolate basis).

**Demand signal:** Jim Ray (jim@jraycpa.com, CPA), ticket fb25d58e, Oct 29 2026: client Mike Martin has IRA basis that needs releasing pro-rata over the conversion years per Form 8606; he has a worksheet (Google Sheet, not shared with us yet). First surfaced in an internal discussion. Most clients have $0 basis, but it matters a lot for anyone with years of nondeductible contributions.

**Estimated effort:** **2-4 days.** The input and the formula are small; the cost is threading it through three engines and the MAGI paths, plus a cache bump.

---

## Unvested premium bonus excluded from a conversion's taxable amount

**The pitch:** Some carriers (Revol One BonusRev) move the unvested part of the premium bonus into the Roth child contract and report only the vested value as taxable — e.g. converting $12,000 of value with a 20% unvested bonus reports $10,000. Converting the whole contract in year 1 with a 22% bonus (0% vested) is taxed on the premium only.

**Today:** the growth engine credits the full bonus at issue and taxes every converted dollar, bonus included. For BonusRev that overstates the conversion tax by up to the bonus percentage while the bonus is unvested (the report is conservative, not optimistic). The carrier notes the client is ultimately responsible for that tax position.

**What it requires:** a product flag (e.g. `bonus.unvested_converts_tax_free`), the vesting schedule actually simulated (bonus vesting base moving with interest/withdrawals), and `taxableConversion = conversion × (1 − unvested share)` threaded through the conversion sizing, bracket fill, and tax-from-IRA gross-up. Also gives a correct surrender value (see the surrender-value bonus-recapture gap).

**Demand signal:** Andrew Perri (ticket c446fdd8, Nov 19 2026) — BonusRev, "they allow the client to convert 100% in first year."

**Estimated effort:** **2–3 days** including golden fixtures.

---

## Penalty-free allowance as a % of initial premium

**The pitch:** Some contracts (Revol One BonusRev: "10% of initial Premium") base the free withdrawal on premium, not contract value. The engine uses contract value, so with a 22% bonus the strict penalty-free cap is ~22% looser than the contract and widens as the value grows. Only matters when the advisor turns on the cap with the strict scope.

**What it requires:** `withdrawals.penalty_free_basis: 'contract_value' | 'premium'` and the cap base switched in growth-formula.ts.

**Demand signal:** surfaced building BonusRev for Andrew Perri (Nov 2026); no advisor has asked yet.

**Estimated effort:** **half a day.**

---

## Income/legacy annuities: buy with the IRA first, then convert inside the contract

**The pitch:** For income-rider products (Allianz 222+, Athene Agility) advisors want to buy the annuity with Traditional IRA money now, so the income-base bonus applies to the full pre-tax premium and starts rolling up right away, and then convert the contract to Roth in place over several years. In Legacy mode the report then shows the benefit base (the 5-year death benefit) at a chosen age.

**Today:** the guaranteed-income engine always converts first (Phase 1, `gi_conversion_years`) and buys the annuity with the Roth afterward (Phase 2), Legacy mode included. The only buy-first scenario is the do-nothing baseline, which never converts. The growth engine converts in place but has no benefit base or 5-year death benefit.

**What it requires:**
- A GI strategy timing option (e.g. `gi_purchase_timing: 'after_conversion' | 'before_conversion'`): purchase at year 0 from the Traditional IRA.
- Conversions taken out of the contract's account value. Tax pulled from the contract reduces the benefit base pro-rata (`benefit_base_draws_down`) and is subject to the penalty-free limit, surrender charges and MVA.
- Roll-up during the conversion years.
- A decision on the conversion's taxable value: account value, or fair market value including the rider (Treas. Reg. 1.408A-4 Q&A-14), which is David's open Q2.
- Report and PDF wording for the new timeline.

**Demand signal:**
- David Abreu (June 2026 build plan, Q1: "buy annuity w/ IRA now → convert in place → BB to heirs over 5 yrs").
- Joshua Williamson (ticket 6248366f, Dec 1 2026, client Joseph Sass: "Why would we want to delay the bonus and convert before buying the annuity?").

**Estimated effort:** **3–5 days** including validation against an Allianz 222+ illustration.
