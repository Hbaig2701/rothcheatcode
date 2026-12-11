'use client'

import { useState } from 'react'
import { Star, Video, Sun, PenTool, FileText, Users, Copy, DollarSign, FileCheck, Printer, Shield, Table2, ArrowUpDown, MoveHorizontal, UserCog, Columns, Tags, HandCoins, Heart, Sparkles, GitCompare, SlidersHorizontal, MessageCircle, GraduationCap, Scale, BookOpen, Calculator, Wrench, TrendingUp, PiggyBank, Split, CalendarClock, LineChart, Building2, ShieldCheck, Maximize2, CalendarDays, Mic, UsersRound } from 'lucide-react'

const updates = [
  {
    id: '59',
    date: 'December 8, 2026',
    title: 'Team Roles, Permissions and a New Team Page',
    description: "Running an agency or a team of advisors? Every member of your workspace can now be an Owner, Admin or User, and you decide what each person can do. Go to Settings \u2192 Team, open Permissions for a teammate, and switch on or off: See all team clients, Edit team clients, Delete team clients, Export reports, and Invite and remove Users.\n\nOwners and anyone allowed to see all team clients also get a Team page in the left menu. It shows each advisor's client and report counts and recent activity, lists every client with filters for advisor and product, and lets you reassign a client to another advisor. A Reports view lets you filter by advisor, client, report type, product and date range.\n\nIt gives you oversight of the whole book of business in one place, while keeping each advisor's clients private when you want them to be.",
    category: 'New Feature',
    icon: UsersRound,
  },
  {
    id: '58',
    date: 'November 20, 2026',
    title: 'Model Clients with After-Tax IRA Money (Form 8606 Basis)',
    description: "You can now enter a client's after-tax IRA basis, the nondeductible contributions or after-tax rollover money already inside their Traditional IRA. Switch on \"IRA Basis (Form 8606)\" in Settings \u2192 Input Panel, then enter the total from line 14 of their latest Form 8606 in Section 2 (Current Account Data), alongside the IRA balance.\n\nThe projection releases that basis tax-free in proportion to each conversion, RMD and withdrawal, using the same pro-rata approach as Form 8606, until it is used up. The year-by-year table gains optional Tax-Free Basis Used and Remaining IRA Basis columns in Adjust Columns, and the Account Summary and PDF show the basis amount for clients who have one. It applies to Growth and No Annuity scenarios.\n\nIt lets you show clients with after-tax IRA dollars a conversion plan built around their own tax picture, which makes the conversation more specific and personal.",
    category: 'New Feature',
    icon: Calculator,
  },
  {
    id: '57',
    date: 'November 17, 2026',
    title: 'Premium Bonus and Anniversary Bonus Columns',
    description: "Growth products with a phased bonus can now show each part of the bonus on its own. Two new optional columns, Premium Bonus and Anniversary Bonus, are available from Adjust Columns on the year-by-year table. Premium Bonus shows the upfront bonus credited at issue, and Anniversary Bonus shows the bonus credited on each contract anniversary within the bonus period.\n\nThe PDF's Contract Details also lists an Anniversary Bonus row (for example 4% \u00d7 3 yrs) for growth products that credit one, so clients can see the full bonus structure of the contract at a glance.",
    category: 'New Feature',
    icon: Columns,
  },
  {
    id: '56',
    date: 'October 29, 2026',
    title: 'Set the Rider Fee on Growth Products',
    description: "Growth products now have an Annual Rider Fee field in Section 3 (New Account Data). Type the exact percentage from your client's contract, or enter 0 if there is no rider.\n\nLeave it blank to use the product's standard fee, which is shown beneath the field. Each client scenario keeps its own fee, and choosing a different product returns the field to that product's default.\n\nIt lets you illustrate the contract in front of you rather than a generic preset, so the numbers you walk through match the paperwork your client will sign.",
    category: 'New Feature',
    icon: SlidersHorizontal,
  },
  {
    id: '55',
    date: 'October 19, 2026',
    title: 'Download Your Sales Call Analysis as a PDF',
    description: "Every completed call in Sales Calls now has a Download PDF button at the top of the call page, plus a PDF + Transcript option that attaches the full transcript to the same document.\n\nUse it to keep a clean written record of each conversation, share the takeaways with a colleague or compliance, or review a call on your own time without opening the app.\n\nLonger recordings are welcome too: uploads can now be up to 50MB.",
    category: 'New Feature',
    icon: Mic,
  },
  {
    id: '54',
    date: 'October 14, 2026',
    title: 'Enter an Exact Date of Birth',
    description: "Under Age and Spouse Age in 1. Client Data there's now a \"Enter date of birth instead\" option. Tick it and you can give the actual date rather than a round number.\n\nIt matters more than it sounds. The IRS works from the age a client reaches during the calendar year, which is the convention behind required distributions, the 65-and-over deductions and Medicare. With a date of birth the projection follows that convention exactly and recalculates every year, so it never drifts out of date.\n\nAge on its own still works and existing clients are untouched \u2014 use the date when the birthday matters, particularly for someone close to an RMD or Medicare threshold.",
    category: 'New Feature',
    icon: CalendarDays,
  },
  {
    id: '53',
    date: 'October 13, 2026',
    title: 'Referral Commissions Now Pay Out Automatically',
    description: "Refer & Earn pays you without you having to ask. Set up a payout account once and your commissions land in your bank on their own.\n\nEvery time an advisor you referred pays their invoice, 30% of it is credited to you \u2014 and they keep 35% off for as long as they stay subscribed. Commissions clear after 30 days, then pay out on the 1st of each month once your balance is over $50.\n\nSettings \u2192 Refer & Earn now shows your pending, ready and paid balances alongside your full payout history, so you can see what's coming and when. There's also a new FAQ there covering how attribution works and when a commission counts.",
    category: 'New Feature',
    icon: HandCoins,
  },
  {
    id: '52',
    date: 'October 9, 2026',
    title: 'Choose Which Inputs You See',
    description: "The client form can be trimmed down to just the fields you actually use. Go to Settings \u2192 Input Panel and switch off the optional features you don't write \u2014 QLAC, tax credits, held-back IRA, AUM allocation and the rest.\n\nAnything you hide stays hidden on new clients but comes back automatically on any existing client whose numbers already use it, so nothing you've already built changes and no projection is recalculated.\n\nParticularly useful on a demo, where a shorter form is an easier story to tell.",
    category: 'New Feature',
    icon: SlidersHorizontal,
  },
  {
    id: '51',
    date: 'October 5, 2026',
    title: 'Convert to a Roth and Keep Managing the Money',
    description: "You can now model the case where the client converts to a Roth and you continue to manage it. Two new controls in section 7.\n\n\"Where does that money go?\" decides whether an allocation is Roth converted and managed, or moved to a taxable brokerage the way it worked before. Converted is usually the stronger story: the tax at the moment of transfer is identical either way, but a Roth has no required distributions and no tax on growth, dividends or rebalancing. On a $2M IRA run to age 95, that difference came to more than $1M in what the family keeps.\n\n\"Advisory fee\" charges your annual fee on the balances you manage, wherever that money sits \u2014 including the Roth once it's converted. By default the same fee is applied to the do-nothing comparison as well, since you would have been managing the same dollars either way. That keeps the comparison about the tax decision rather than about the fee.",
    category: 'New Feature',
    icon: PiggyBank,
  },
  {
    id: '50',
    date: 'October 5, 2026',
    title: 'Print Your Logo Larger',
    description: "Your logo can now print bigger on client reports. Settings \u2192 Business has a size choice of small, medium or large, and the export dialog lets you change it for one report without touching your default.\n\nSmall is the size reports have always used, so nothing changes unless you choose otherwise. The aspect ratio is always preserved, so a wide logo may still be limited by its width rather than its height.",
    category: 'Enhancement',
    icon: Printer,
  },
  {
    id: '49',
    date: 'October 2, 2026',
    title: 'Breakeven Analysis on the Results Dashboard',
    description: "A new Breakeven Analysis card shows the ages at which the strategy pulls ahead of doing nothing \u2014 when total net worth overtakes the baseline, when the legacy to heirs overtakes it, and the milestones in between.\n\nHover any milestone title to see what it means and the assumptions behind it.\n\nIt answers the question clients tend to ask first: when does this actually start paying off?",
    category: 'New Feature',
    icon: Scale,
  },
  {
    id: '48',
    date: 'September 29, 2026',
    title: 'Full-Screen Inputs',
    description: "The Inputs tray can expand to fill the screen. Use the button next to the close X to expand it, and Esc to go back.\n\nWhichever mode you leave it in is remembered, including after you hit Update Scenario, so you're not resizing it every time.\n\nHelpful when you're working through a longer form or sharing your screen with a client.",
    category: 'Enhancement',
    icon: Maximize2,
  },
  {
    id: '47',
    date: 'September 24, 2026',
    title: 'Your Compliance Disclosure on Client Reports',
    description: "You can now add your broker-dealer's or RIA's required disclosure language once and have it appear on every client-facing report you produce.\n\nGo to Settings → Business and fill in \"Compliance Disclosure\". Whatever you type there prints on the reports you hand to clients, so you don't have to add it by hand or explain its absence to your compliance team. Leave it blank and nothing prints.",
    category: 'New Feature',
    icon: ShieldCheck,
  },
  {
    id: '46',
    date: 'September 24, 2026',
    title: 'Grow Recurring Income Year Over Year',
    description: "The Recurring button in the Non-SSI Income section now takes an annual increase. Set a start age, an end age, an amount, and a percentage, and the software fills every year with the amount growing by that percentage.\n\nBefore, Recurring could only repeat one flat figure, so anything that rises over time — a pension with a COLA, rental income, dividends — had to be typed in year by year. Now it's one entry.",
    category: 'Enhancement',
    icon: TrendingUp,
  },
  {
    id: '45',
    date: 'September 23, 2026',
    title: 'Five More Carrier Products',
    description: "New products in the Community library, ready to pick on any client with the real bonus, surrender schedule, free-withdrawal rules and state availability already filled in:\n\n* Knighthead Chartline Bonus 10\n* North American Secure Horizon Accelerator (with and without the strategy charge)\n* Delaware Life Momentum Growth\n* American Equity IncomeShield 10\n\nEach one is checked against the carrier's own illustration before we publish it. Find them under Settings → My Products → browse the Community library. If a product you write isn't there, send us the brochure and rate sheet and we'll build it.",
    category: 'New Feature',
    icon: Building2,
  },
  {
    id: '44',
    date: 'September 22, 2026',
    title: 'Clearer Results Summary on the PDF',
    description: "The Results box on page 2 of the report now explains itself. Under \"Lifetime Wealth Before\" it reads \"Without a Roth conversion, after all taxes\", and under \"Lifetime Wealth After\" it reads \"With the Roth conversion, after all taxes\".\n\nAdvisors told us clients were looking at those two figures without knowing what was being compared. Now the page answers it before they ask.",
    category: 'Enhancement',
    icon: FileText,
  },
  {
    id: '43',
    date: 'September 18, 2026',
    title: 'QLAC Modelling',
    description: "You can now show what a Qualified Longevity Annuity Contract does to a client's plan. Open Section 4 (Tax Data) and enter a QLAC premium, the age income starts, and the death benefit option.\n\nThat premium comes out of the IRA balance for RMD purposes, so the forced distributions in the client's seventies and eighties drop, and the income switches on later at the age you choose. The projection carries it through the year-by-year tables, the charts and the report, so you can put a QLAC and a Roth conversion side by side and show which does more.",
    category: 'New Feature',
    icon: CalendarClock,
  },
  {
    id: '42',
    date: 'September 10, 2026',
    title: 'Tax on Conversion Column',
    description: "A new year-by-year column showing the federal and state tax attributable to that year's conversion in a single figure, on screen and on the PDF's Strategy Account Overview.\n\nIt sits alongside \"Tax from IRA\", which counts only the dollars actually pulled out of the annuity. When a client pays the conversion tax from a brokerage account, \"Tax from IRA\" reads zero — so this column makes sure the cost of the conversion is visible either way. Add it from Adjust Columns.",
    category: 'New Feature',
    icon: Table2,
  },
  {
    id: '41',
    date: 'September 10, 2026',
    title: 'Account Summary States the Age',
    description: "The Account Summary now says which age its \"Final\" figures are as of — \"Final Roth Value (as of age 95)\", and the same on Final Traditional IRA and Total Portfolio.\n\nIt follows whatever end age you've set on the client, so when you're walking someone through the numbers there's no ambiguity about the time frame you're illustrating.",
    category: 'Enhancement',
    icon: CalendarClock,
  },
  {
    id: '40',
    date: 'August 7, 2026',
    title: 'Laddered Products Follow Their Own Crediting Schedule',
    description: "Some annuities don't credit a level rate — they build slowly early on and compound harder in the last few years of the term. Those products now project on their real year-by-year schedule instead of one flat rate.\n\nBoth sides of the comparison ride the same schedule, so the do-nothing baseline and the conversion strategy stay apples-to-apples and the report isolates the tax decision rather than a return difference.",
    category: 'Enhancement',
    icon: LineChart,
  },
  {
    id: '39',
    date: 'July 24, 2026',
    title: 'No Annuity Mode',
    description: "A product preset called \"No Annuity (Roth Conversion Only)\" for clients where there's no annuity in the picture and you just want to show the conversion itself.\n\nPick it in Section 3 and the money simply compounds at the rate you set. Every annuity term disappears from the form, the report, Story Mode and the PDF — no bonus, no surrender schedule, no carrier language — so the client sees a clean Roth conversion illustration and nothing they'd have to ask about.",
    category: 'New Feature',
    icon: Scale,
  },
  {
    id: '38',
    date: 'July 14, 2026',
    title: 'Refer & Earn',
    description: "You can now enrol yourself in the referral programme from Settings → Refer & Earn. You get your own link, your referrals get 35% off, and you earn 30% commission — around $579 a year for every advisor who signs up through you.\n\nThe page shows who's signed up, who's started and not finished, and what you've earned, so you can follow up with the ones still sitting on the fence.",
    category: 'New Feature',
    icon: HandCoins,
  },
  {
    id: '37',
    date: 'July 6, 2026',
    title: 'Hold Back Part of the IRA',
    description: "For clients who are only moving part of their IRA into the annuity, you can now model the rest properly instead of pretending it isn't there.\n\nEnter the amount going into the annuity as the Qualified Account Value, then in Section 4 (Tax Data) tick \"RMDs Handled Externally\" and enter the balance being left behind along with its own growth rate. The software works out the RMDs on that held-back money each year and stacks them into the client's income, so the conversion gets taxed in the right brackets.\n\nThere's also a new \"RMD (External)\" column so you can see those forced distributions year by year.",
    category: 'New Feature',
    icon: Split,
  },
  {
    id: '36',
    date: 'July 5, 2026',
    title: 'More Training Lessons',
    description: "Two new lessons in the Training Centre: \"Understanding Your Client's Results\", which walks through reading a finished report, and \"How to Submit a Support Ticket\", which shows how to get us what we need to answer you quickly.\n\nThe lesson list is now expandable, and videos only load when you open one, so the page comes up straight away.",
    category: 'Enhancement',
    icon: GraduationCap,
  },
  {
    id: '35',
    date: 'July 2, 2026',
    title: 'Net (After-Tax) Withdrawals',
    description: "Withdrawals in Section 8 can now be entered as the amount the client actually wants in their pocket, rather than the gross amount leaving the account.\n\nSet a row's Amount type to \"Net (after-tax)\" and the do-nothing side grosses up its IRA withdrawal to cover the tax that pull triggers — so if the client needs $50,000 to live on, the baseline pulls what it really takes to net that, and drains faster accordingly. The Roth side stays at $50,000 because that money is already after-tax.\n\nIt makes the two sides a fair comparison when you're modelling real spending.",
    category: 'New Feature',
    icon: PiggyBank,
  },
  {
    id: '34',
    date: 'July 1, 2026',
    title: 'Collapsible Form Sections',
    description: "The client form (and the Inputs panel on the report) now organizes into collapsible sections: Client Data, Current Account Data, New Account Data, and so on.\n\nOnly Client Data is open when you land; click any section header to expand it, or use \"Expand all / Collapse all\" at the top. Fill in what you need, and if a required field is empty, its section opens automatically when you save so you can spot it right away.",
    category: 'New Feature',
    icon: SlidersHorizontal,
  },
  {
    id: '33',
    date: 'June 25, 2026',
    title: 'Apply Your Favourite Columns in One Click',
    description: "Set your go-to year-by-year column layout once, then apply it anywhere. The table header now has an \"Apply my favourite columns\" button that snaps any client's table to the layout you saved in Settings under \"My Columns\".\n\nYour column choices and order are saved to your account, so they follow you across every device you sign in on.",
    category: 'New Feature',
    icon: Columns,
  },
  {
    id: '32',
    date: 'June 24, 2026',
    title: 'Tax-Credit Carryforward',
    description: "You can now enter tax credits a client is carrying — for example a disaster-relief or other carryover credit — in the \"Tax Credits\" field of Section 4 (Tax Data). The engine applies them against the federal conversion tax dollar-for-dollar, year by year, until the pool runs out.\n\nUnlike a deduction (which lowers taxable income), a credit directly reduces the tax owed, so a client sitting on a large carryover can convert far more cheaply. Both the do-nothing baseline and the conversion strategy get the full credit, so the comparison stays fair.",
    category: 'New Feature',
    icon: HandCoins,
  },
  {
    id: '31',
    date: 'June 24, 2026',
    title: 'Guaranteed Income: Legacy / No-Income Mode',
    description: "For clients buying an annuity purely to leave a larger, tax-free death benefit rather than to take income, there's now a dedicated Legacy mode. Turn it on and the report focuses entirely on the enhanced death benefit: how the benefit base rolls up, what the heirs receive, and how a Roth annuity leaves it tax-free versus a taxable traditional one.\n\nIt comes with a legacy-specific report view, Story Mode, and PDF, so the whole illustration speaks to the legacy goal: the death benefit, not an income stream.",
    category: 'New Feature',
    icon: Shield,
  },
  {
    id: '30',
    date: 'May 19, 2026',
    title: 'AI Chat Assistant (Beta)',
    description: "A new floating chat in the bottom-right of every page. Ask anything about your clients, the math, the theory, the assumptions, or how to use a feature. The assistant knows the platform end-to-end and can pull up real numbers from any client's projection (lifetime wealth advantage, year-by-year bracket, conversion sizing, heir tax impact) so the answers are grounded in your data, not generic AI guesses.\n\nWhat it does well today:\n\n* Explains why a number is what it is (\"why is Tax on RMDs lower than Total Tax?\", \"why didn't conversions trigger this year?\")\n* Pulls up specific years on demand and walks you through them\n* Compares clients side by side\n* Catches actual bugs and offers to file a support ticket with the right context attached\n* Knows the real IRS brackets, RMD divisors, IRMAA tiers, and engine defaults we use\n\nUpload a screenshot if you want it to look at something specific. Past conversations are saved so you can come back to them. It's marked Beta because we're still polishing; if it gets a number wrong or sounds off, let us know.",
    category: 'New Feature',
    icon: MessageCircle,
  },
  {
    id: '29',
    date: 'May 18, 2026',
    title: 'Favourite Column Layouts in Settings',
    description: "Tired of re-picking the same columns on every new client? Settings now has a \"My Columns\" tab where you set your favourite year-by-year layout once. Every new client opens with that layout by default.\n\nSeparate favourites for Growth FIA and Guaranteed Income reports (since the useful columns differ). Per-client edits still win once you make them, so you can fine-tune a single client without losing the default for everyone else.",
    category: 'New Feature',
    icon: Columns,
  },
  {
    id: '28',
    date: 'May 15, 2026',
    title: 'Parallel Tax Breakdowns in the Lifetime Tax Card',
    description: "The Lifetime Tax Cost tooltip now shows matching buckets on both sides:\n\n* Baseline: Tax on RMDs (marginal) + Other baseline income tax + IRMAA + Heir\n* Strategy: Conversion tax + Tax on remaining RMDs + AUM drag + Other + Penalty + IRMAA + Heir\n\nBefore, baseline collapsed to a single \"Income tax on RMDs (lifetime)\" line that was actually total fed+state lumped together, which made the comparison feel apples-to-oranges. Now the buckets line up so you can see exactly where each side spends its tax dollars.\n\nThe \"Tax on RMDs\" number you see here is the marginal tax caused by the RMDs themselves (not the year's full tax bill). Same figure now appears in the PDF Distributions summary, locked in with a fixture test so it can't silently drift on future calculation changes.",
    category: 'Enhancement',
    icon: Scale,
  },
  {
    id: '27',
    date: 'May 14, 2026',
    title: 'PDF Glossary & Assumptions Page (Optional)',
    description: "When exporting a PDF, you can now toggle on a Glossary page that defines every term the report uses (Lifetime Wealth, Tax on RMDs, Forced Distributions, Conversion Cost & Payback, etc.) plus the key engine assumptions (rate of return, heir tax rate, end age, RMD divisors).\n\nGreat for clients who want to understand what they're looking at without having to interrupt the meeting to ask. Toggle it in the same Export Report dialog where you pick which tables to include.",
    category: 'New Feature',
    icon: BookOpen,
  },
  {
    id: '26',
    date: 'May 13, 2026',
    title: 'Roth Theory Training Curriculum',
    description: "The Training Centre now has a full 8-module curriculum on the theory behind Roth conversions, separate from the platform walkthrough videos. Each module pairs a short narrative with an interactive playground so you can move sliders and see the math respond in real time.\n\nModules cover: marginal vs effective tax, bracket-fill conversions, gross-up math (pay tax from inside vs outside the IRA), RMDs and the age-73 cliff, the IRMAA cliff, the widow's penalty, annuity bonuses and conversions, and a capstone on reading a report end-to-end.\n\nFind it under Training in the sidebar. Progress badges track which modules you've completed.",
    category: 'New Feature',
    icon: GraduationCap,
  },
  {
    id: '25',
    date: 'May 18, 2026',
    title: 'Custom Product Saves Now Stick',
    description: "Fixed a bug where custom products built on top of an engine preset would have their bonus, carrier name, and surrender values silently overwritten with the preset's defaults on certain page renders. If you'd set your Allianz custom product to a 15% bonus but kept seeing it revert to 14%, this is why.\n\nNow when a custom product is loaded, every field you defined is sticky. The Bonus field is also no longer locked on custom products (the lock icon was meant for built-in presets, not your own).",
    category: 'Bug Fix',
    icon: Wrench,
  },
  {
    id: '24',
    date: 'May 12, 2026',
    title: 'New \"Total Fed Tax on IRA W/D\" Column',
    description: "Added a new year-by-year column that sums federal tax on conversions AND on RMDs in a single number. Useful when you want to see what the IRA's tax cost was for the year regardless of whether the dollars came out as a conversion or a forced RMD.\n\nPair it with the existing \"Fed Tax (Conversions)\" column to isolate the conversion-only piece. The new column is auto-added to existing column preferences so you don't have to re-pick.",
    category: 'Enhancement',
    icon: Calculator,
  },
  {
    id: '23',
    date: 'May 5, 2026',
    title: 'Voluntary IRA / Roth Withdrawals',
    description: 'Schedule voluntary withdrawals from the IRA or Roth at specific ages — on top of RMDs and conversions. Each row picks a year, amount, and source: Traditional IRA, Roth, or Auto. The "Auto" source pulls from Roth first and falls back to IRA, which gives the natural baseline-vs-strategy comparison: the baseline drains the IRA, the strategy uses the Roth bucket the conversions built up.\n\nIRA pulls add to taxable income (federal/state/IRMAA/SS torpedo), Roth pulls are tax-free, and pulls before age 59½ trigger the 10% early-withdrawal penalty automatically.\n\nFind it in the new "IRA / Roth Withdrawals" section of the client form.',
    category: 'New Feature',
    icon: HandCoins,
  },
  {
    id: '22',
    date: 'May 4, 2026',
    title: "Widow's Penalty Analysis",
    description: "When you check \"Show Widow's Penalty\" on an MFJ client, the report now surfaces a dedicated section below the year-by-year table. It re-prices every projected year side-by-side as Married Filing Jointly vs. Single, showing the bracket compression, the lost SS check, and the incremental tax burden the surviving spouse would face year by year.\n\nA new \"First-Death Age\" input (default: older spouse + 85) lets you anchor the analysis to a specific year — so you can illustrate \"if it happens in 5 years\" or \"if your husband lives to 90\" without changing the rest of the projection.\n\nWorks for Growth FIA and Guaranteed Income clients — the analysis consumes the same projection your dashboard is already showing, so the joint baseline matches what's on the report.",
    category: 'New Feature',
    icon: Heart,
  },
  {
    id: '21',
    date: 'May 3, 2026',
    title: 'AI Product Builder',
    description: "Build custom carrier products in seconds and use them on illustrations alongside the built-in presets. Three creation paths in Settings → My Products:\n\n• Upload a brochure or spec sheet (most accurate — AI reads the carrier PDF)\n• Search by product name (quick web research)\n• Manual builder for when you already know the specs\n\nThe AI extracts every parameter — bonus type and percentage, vesting schedule, surrender charges, rider fees, roll-up rates, payout factors, state variations — and flags anything it had to assume so you can verify before using on a client.\n\nCustom products show up in your scenario picker grouped under \"Yours\" alongside system presets. The engine honors all of it: rider fee, GI roll-up rate, payout factors, bonus targeting, and per-state bonus/surrender overrides all flow through to the projection.",
    category: 'New Feature',
    icon: Sparkles,
  },
  {
    id: '20',
    date: 'April 27, 2026',
    title: 'Year-by-Year Comparison View',
    description: "The year-by-year table on Growth FIA reports now has a third tab: Comparison. Each money column you've selected expands into three side-by-side sub-columns — Baseline / Strategy / Δ — so you can see exactly where the strategy diverges year by year.\n\nUses the same column selector as the Strategy and Baseline tabs, so your column choice carries across all three views.",
    category: 'New Feature',
    icon: GitCompare,
  },
  {
    id: '19',
    date: 'April 25, 2026',
    title: 'New Conversion Options & Product Updates',
    description: "Several improvements to how conversions are sized and which products are available:\n\n• \"0%\" tax bracket on the conversion ceiling — fills just up to the standard deduction so federal tax stays at $0 (useful for low-income clients with disability income or pre-SS years).\n\n• \"Partial Conversion\" type — convert exactly N dollars total across the projection, leaving the rest in the IRA. Engine optimizes year-by-year fills until the cumulative cap is hit.\n\n• \"Carrier Penalty-Free Cap\" toggle — when on, each year's conversion is capped at the contract's penalty-free withdrawal allowance during the surrender period. Models Allianz / American Equity-style contracts where exceeding the limit triggers surrender charges.\n\n• Phased Bonus Growth preset bonus updated 8% → 11% to match EquiTrust's current contract (8% base + 3% promo). Anniversary 4% × 3 years still applies.\n\n• New \"Generic Income Product\" preset — fully customizable Guaranteed Income illustration when no specific carrier preset fits.",
    category: 'Enhancement',
    icon: SlidersHorizontal,
  },
  {
    id: '18',
    date: 'April 22, 2026',
    title: 'Breakeven Reframed as Tax Payback',
    description: "The Breakeven chart now models \"tax payback\" instead of legacy-to-heirs crossover — the year the conversion's upfront tax hit is recovered through future tax savings + heir benefit + product bonus. The old framing produced \"never breaks even\" results for many advisors; the new one matches how most planners actually pitch the strategy.\n\nThe chart, summary stat, and tooltip text all use the same number now, so what's on the dashboard matches what's in the conversation.",
    category: 'Enhancement',
    icon: Star,
  },
  {
    id: '17',
    date: 'April 18, 2026',
    title: 'Customizable Columns for Guaranteed Income Products',
    description: 'Your Guaranteed Income reports now use the same adjustable year-by-year table as Growth FIA. Hit "Adjust Columns" to pick from 40+ data points, including seven GI-specific columns: Phase (Convert/Purchase/Grow/Income), GI Income (Net), Cumulative GI Income, Roll-Up Growth, Payout Rate, Conversion Tax, and Product Bonus.\n\nThe old fixed Summary/Strategy/Baseline layout is now a simpler Strategy/Baseline toggle — show whatever columns your client conversation actually needs.',
    category: 'New Feature',
    icon: Table2,
  },
  {
    id: '16',
    date: 'April 18, 2026',
    title: 'Reorderable Columns with Drag & Drop',
    description: 'The column selector now has a dedicated "Selected Columns" section at the top. Grab any column by its handle and drag it up or down to reorder how they appear in your table. Unchecking a selected column sends it back to the "Available Columns" pool below; checking one adds it to the end of your selection.\n\nYour custom order is saved per client, so each scenario keeps its own layout.',
    category: 'Enhancement',
    icon: ArrowUpDown,
  },
  {
    id: '15',
    date: 'April 17, 2026',
    title: 'Expanded Column Limit & Excel-Style Horizontal Scroll',
    description: 'Raised the maximum from 10 to 20 visible columns. When your selection exceeds the screen width, the table now scrolls horizontally like a spreadsheet — Year and Age stay pinned on the left while the rest of the columns slide under your cursor.\n\nNumeric columns are also now right-aligned with monospaced digits for easier scanning.',
    category: 'Enhancement',
    icon: MoveHorizontal,
  },
  {
    id: '14',
    date: 'April 17, 2026',
    title: 'Per-Client Column Preferences',
    description: 'Column selections and widths are now saved per client instead of globally. Customize one client\'s view for a tax deep dive and another\'s for an IRMAA focus — switching between them preserves each setup automatically.',
    category: 'Enhancement',
    icon: UserCog,
  },
  {
    id: '13',
    date: 'April 16, 2026',
    title: 'Per-Income-Type Projection Columns',
    description: 'Building on structured income categories, you can now add dedicated columns to your year-by-year table for each income type — Pension, Rental Income, Dividends & Interest, Capital Gains, Wages, Annuity, and Other. Break down exactly where each year\'s income is coming from at a glance.',
    category: 'New Feature',
    icon: Columns,
  },
  {
    id: '12',
    date: 'April 16, 2026',
    title: 'Structured Income Categories',
    description: 'Non-SSI income entries now carry a type: Pension, Rental, Dividends & Interest, Capital Gains, Wages / Part-Time, Annuity, or Other. Categorize each entry individually so the data flows through to both the client questionnaire and the year-by-year projection with proper categorization.',
    category: 'Enhancement',
    icon: Tags,
  },
  {
    id: '11',
    date: 'April 9, 2026',
    title: 'Penalty-Free Withdrawal Warnings',
    description: 'The report now flags years where Roth conversions exceed the annuity\'s penalty-free withdrawal allowance during the surrender period. A collapsible warning section shows each affected year, the excess amount, the applicable surrender charge percentage, and the estimated charge.\n\nThis helps you quickly spot potential surrender penalties and adjust conversion amounts accordingly.',
    category: 'Enhancement',
    icon: Shield,
  },
  {
    id: '10',
    date: 'April 9, 2026',
    title: 'Story Mode Print & PDF Export',
    description: 'You can now print or save the Story Mode narrative report as a PDF directly from your browser. Click the print icon at the top of the story view to generate a clean, client-ready document that walks through the retirement strategy in plain English.\n\nPerfect for handing off to clients who prefer a written summary over tables and charts.',
    category: 'New Feature',
    icon: Printer,
  },
  {
    id: '9',
    date: 'April 8, 2026',
    title: 'Customizable PDF Report Sections',
    description: 'When exporting a PDF report, you now get a checklist to pick exactly which tables to include. Choose from 6 sections: Baseline Income Projection, Strategy Income Projection, Tax-Free Roth Growth, Conversion Cost & Payback, Legacy Comparison, and RMD Avoidance.\n\nThis lets you tailor each report to the conversation you\'re having with a specific client, rather than overwhelming them with every table.',
    category: 'New Feature',
    icon: FileCheck,
  },
  {
    id: '8',
    date: 'April 7, 2026',
    title: 'Recurring Income Fill',
    description: 'Tired of adding non-SSI income entries one year at a time? The new "Recurring" button lets you bulk-fill income from now until a target age with a single click. Set the annual gross taxable and tax-exempt amounts, pick an end age, and hit Fill.\n\nExisting entries outside the range are preserved, so you can layer recurring income on top of one-off entries.',
    category: 'Enhancement',
    icon: DollarSign,
  },
  {
    id: '7',
    date: 'April 5, 2026',
    title: 'Multi-Scenario Support & Client Duplication',
    description: 'You can now duplicate any client to quickly model different strategies side by side. Change the conversion type, tax rate ceiling, or product preset on the copy and compare the projections without losing your original scenario.\n\nGreat for showing clients the impact of aggressive vs. conservative Roth conversion approaches.',
    category: 'New Feature',
    icon: Copy,
  },
  {
    id: '6',
    date: 'April 3, 2026',
    title: 'Client Intake Questionnaire',
    description: 'Generate a shareable link that your clients can use to submit their financial details directly into the platform. The intake form collects everything needed to build a projection — account balances, filing status, Social Security, and more.\n\nOnce submitted, a new client record is automatically created and ready for you to review and run scenarios on. No more back-and-forth data collection over email.',
    category: 'New Feature',
    icon: Users,
  },
  {
    id: '5',
    date: 'March 31, 2026',
    title: 'Light Mode Support',
    description: 'We have officially rolled out a pristine Light Mode for the entire platform! Designed for enhanced readability in brightly lit environments, you can easily toggle between a dark and light theme to suit your workflow.\n\nYou can access this right now by going to Settings -> Appearance and toggling your theme.',
    category: 'Feature',
    icon: Sun,
  },
  {
    id: '4',
    date: 'March 31, 2026',
    title: 'Platform Updates Channel Launched',
    description: 'Welcome to the new Updates channel! This is your central hub for discovering the latest features, enhancements, and performance improvements we bring to the platform.\n\nUpdates are timestamped and organized so you always know what\'s new and why it matters for your advisory workflow.',
    category: 'Announcement',
    icon: Star,
  },
  {
    id: '3',
    date: 'March 29, 2026',
    title: 'Training Centre with Video Guides',
    description: 'We have launched a brand new Training Centre to help you hit the ground running! Dive right into guided video walkthroughs to learn step-by-step how to enter client details, model financial scenarios, and customize beautiful PDF reports for your clients.\n\nThese concise tutorials are located in the "Training" tab on the left sidebar to ensure you get the most out of Retirement Expert.',
    category: 'New Feature',
    icon: Video,
  },
  {
    id: '2',
    date: 'March 20, 2026',
    title: 'Chart and Report Annotations',
    description: 'You can now add custom annotations directly to projection charts and graphs! This lets you highlight key milestones, clarify tax implications, or emphasize critical insights for your clients, making the discussion on retirement strategies more interactive and personalized.',
    category: 'Feature',
    icon: PenTool,
  },
  {
    id: '1',
    date: 'March 15, 2026',
    title: 'White-Label PDF Reporting',
    description: 'Elevate your brand with comprehensive White-Label PDF Reporting. You can now customize your generated PDF reports with your own firm\'s logo and custom elements. Deliver a premium, seamless experience to your clients with reports that look completely tailored to your business.',
    category: 'New Feature',
    icon: FileText,
  }
]

export function UpdatesList() {
  const [visibleCount, setVisibleCount] = useState(4)

  const showMore = () => {
    setVisibleCount(prev => prev + 4)
  }

  return (
    <div className="space-y-6">
      {updates.slice(0, visibleCount).map((update) => (
        <div
          key={update.id}
          className="flex flex-col md:flex-row gap-6 p-6 rounded-[14px] bg-bg-card border border-border-default transition-all hover:border-gold-border"
        >
          {/* Left col: Date & Category */}
          <div className="md:w-56 shrink-0 flex flex-col gap-3">
            <span className="text-sm font-medium text-text-dimmer pt-1">{update.date}</span>
            <div className="inline-flex max-w-fit items-center rounded-md border border-border-default px-2.5 py-1 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 bg-accent/50 text-foreground shadow-sm">
              <update.icon className="w-3.5 h-3.5 mr-1.5 text-gold" />
              {update.category}
            </div>
          </div>

          {/* Right col: Content */}
          <div className="flex-1">
            <h2 className="text-[20px] font-display font-semibold text-foreground mb-2.5">{update.title}</h2>
            <p className="text-[15px] text-text-dim leading-relaxed whitespace-pre-wrap">
              {update.description}
            </p>
          </div>
        </div>
      ))}

      {updates.length === 0 && (
        <div className="py-12 text-center border-2 border-dashed border-border-default rounded-[14px]">
          <p className="text-text-dimmer">No updates published yet.</p>
        </div>
      )}

      {visibleCount < updates.length && (
        <div className="pt-4 flex justify-center">
          <button
            onClick={showMore}
            className="inline-flex items-center justify-center rounded-[10px] text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 border border-border-default bg-bg-card shadow-sm hover:bg-accent hover:text-accent-foreground h-11 px-8 hover:border-gold-border"
          >
            Show Older
          </button>
        </div>
      )}
    </div>
  )
}
