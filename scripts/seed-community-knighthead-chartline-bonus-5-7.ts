/**
 * Seed the "Knighthead Chartline Bonus 5" and "Knighthead Chartline Bonus 7"
 * community products, and (with --adopt <user_id>) copy both into an
 * advisor's My Products the same way the UI's "Adopt" does.
 *
 * Requested in ticket ff3d505f (info@retirementsolutions4u.net, client William
 * Rodriguez, NJ, age 73) — wanted shorter terms than the Chartline Bonus 10.
 *
 * SOURCE: the advisor's attachment "Chartline_Bonus_Rate_Sheet_State_
 * Availability_Guide.pdf" (Knighthead rate sheet, RATES EFFECTIVE 11/16/26):
 *   - Premium bonus: 5-year 10% / 7-year 14% (issue ages 0–75); ages 76–80
 *     get 5% / 7%. The engine has no age-banded bonus, so a 76–80 client
 *     needs the bonus changed on the client form (same as the 10-year).
 *   - Crediting rates are identical across the 5/7/10-year terms. Default
 *     rate = 1-year S&P 500 cap, $100K+ band: 6.50% (under $100K: 6.00%).
 *   - State guide: not licensed NY, VT, NH, MA, CT; CA "pending approval"
 *     → treated as not available until approved.
 *
 * Carried over from the 10-year product (scripts/seed-community-knighthead-
 * chartline-bonus-10.ts, verified against Knighthead's illustration — same
 * contract form ICC25-KHL-FIA, only the term/bonus differ):
 *   - Bonus credited to contract value at issue; no fees / no rider charge.
 *   - Free withdrawals: year 1 = 0% (RMDs only), year 2+ = 10%. MVA applies.
 *   - Min premium $25,000; max $2,000,000 without home-office approval.
 *
 * ASSUMED (not in either attachment, not found publicly): the year-by-year
 * withdrawal-charge schedules. 5-year 9/8/7/6/5 and 7-year 9/8/7/6/5/4/3.
 * These ONLY feed the Surrender Value display — conversions use the term
 * length + 10% free withdrawal, and wealth/legacy never read surrender value
 * (growth-formula.ts step 4). Replace with the contract data page when the
 * advisor sends it.
 *
 * Idempotent: community rows upsert on name; adoption skips a product the
 * advisor already has.
 *
 * Usage:
 *   npx tsx scripts/seed-community-knighthead-chartline-bonus-5-7.ts
 *   npx tsx scripts/seed-community-knighthead-chartline-bonus-5-7.ts --adopt <user_id>
 */

import { createClient } from '@supabase/supabase-js';
import { config } from 'dotenv';
import { resolve } from 'path';

config({ path: resolve(process.cwd(), '.env.local'), quiet: true } as never);

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local');
  process.exit(1);
}
const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });

function chartline(term: 5 | 7, bonus: number, olderBonus: number, schedule: number[]) {
  return {
    name: `Knighthead Chartline Bonus ${term}`,
    description:
      `Knighthead Life Chartline Bonus fixed indexed annuity, ${term}-year withdrawal charge period: ${bonus}% premium bonus credited at issue (issue ages 0–75; ages 76–80 receive ${olderBonus}% — change the bonus on the client form for those clients), no fees, 10% free withdrawals from contract year 2 (year 1: RMDs only), MVA applies. Bonus and rates from Knighthead's 11/16/2026 rate sheet. Default rate is the 1-year S&P 500 cap for premium of $100K or more (6.50%); under $100K the cap is 6.00%, so lower the Rate of Return for those clients. Set the credited rate per client. Max premium $2M without home-office approval. Not licensed in NY, VT, NH, MA, CT; pending approval in CA. Note: the ${term}-year withdrawal-charge percentages are estimated (not on the rate sheet) — they only affect the surrender-value figure, which also excludes premium-bonus recapture. Neither affects the Roth conversion or legacy numbers.`,
    carrier_name: 'Knighthead Life (Merit Life Insurance Co.)',
    carrier_product_name: `Chartline Bonus — ${term}-Year Withdrawal Charge Period (${bonus}% bonus)`,
    category: 'growth' as const,
    archetype: 'growth-immediate' as const,
    // Same preset as the validated Chartline Bonus 10. The custom product's own
    // config supplies term, schedule, bonus and the 0% fee (applyCustomProduct
    // writes them onto the client), so preset defaults never apply.
    engine_preset: 'high-bonus-long-term-growth' as const,
    modifier_flags: ['has_mva'] as string[],
    config: {
      bonus: {
        percentage: bonus,
        type: 'immediate',
        applies_to: 'account_value',
        vesting_years: null,
        vesting_schedule: null,
        anniversary_rate: null,
        anniversary_years: null,
        confidence: 'verified',
      },
      surrender: { years: term, schedule, confidence: 'assumed' },
      fees: { annual_rider_fee: 0, fee_duration: 'surrender_period', confidence: 'verified' },
      withdrawals: {
        penalty_free_percent: 10,
        year_1_rule: 'custom',
        year_1_custom_percent: 0, // year 1: RMDs only, no free withdrawal
        cumulative_withdrawal: false,
        cumulative_percent: null,
        confidence: 'verified',
      },
      income: null,
      other: {
        mva_applies: true,
        return_of_premium_year: null,
        min_premium: 25000,
        max_premium: 2000000,
        min_issue_age: 0,
        max_issue_age: 80,
        confidence: 'verified',
      },
      form_defaults: { rate_of_return: 6.5 }, // S&P 500 cap, $100K+ band, 11/16/2026
      state_availability: {
        not_available: ['NY', 'VT', 'NH', 'MA', 'CT', 'CA'],
        bonus_overrides: {},
        age_overrides: {},
        mva_overrides: {},
        surrender_overrides: {},
        vesting_overrides: {},
        min_premium_overrides: {},
        confidence: 'verified',
      },
    },
    source_custom_product_id: null as string | null,
    created_by: null as string | null,
    is_published: true,
  };
}

const rows = [
  chartline(5, 10, 5, [9, 8, 7, 6, 5]),
  chartline(7, 14, 7, [9, 8, 7, 6, 5, 4, 3]),
];

(async () => {
  const adoptIdx = process.argv.indexOf('--adopt');
  const adoptUser = adoptIdx > -1 ? process.argv[adoptIdx + 1] : null;

  for (const row of rows) {
    const { data: cp, error } = await admin
      .from('community_products')
      .upsert(row, { onConflict: 'name' })
      .select('id, name, carrier_name, carrier_product_name, category, archetype, engine_preset, modifier_flags, config')
      .single();
    if (error || !cp) {
      console.error(`Seed failed for ${row.name}:`, error?.message);
      process.exit(1);
    }
    console.log(`Seeded community product: ${cp.name} (id=${cp.id})`);

    if (!adoptUser) continue;
    const { data: existing } = await admin
      .from('custom_products')
      .select('id')
      .eq('user_id', adoptUser)
      .eq('name', cp.name)
      .maybeSingle();
    if (existing) {
      console.log(`  already in My Products (id=${existing.id}) — skipped`);
      continue;
    }
    // Mirrors lib/products/community-repository.ts adoptCommunityProduct().
    const { data: adopted, error: aErr } = await admin
      .from('custom_products')
      .insert({
        user_id: adoptUser,
        name: cp.name,
        carrier_name: cp.carrier_name,
        carrier_product_name: cp.carrier_product_name,
        category: cp.category,
        archetype: cp.archetype,
        engine_preset: cp.engine_preset,
        modifier_flags: cp.modifier_flags,
        config: cp.config,
        source: 'adopted_from_community',
        community_product_id: cp.id,
      })
      .select('id')
      .single();
    if (aErr) {
      console.error(`  adopt failed:`, aErr.message);
      process.exit(1);
    }
    console.log(`  adopted into ${adoptUser} (custom_product id=${adopted.id})`);
  }
  process.exit(0);
})();
