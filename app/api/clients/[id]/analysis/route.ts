import { withExactBirthDates } from "@/lib/calculations/utils/age";
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import type { Client } from '@/lib/types/client';
import { resolveQlacSides, applyQlacToResult } from '@/lib/calculations/utils/qlac';
import { applyHeldBackIraRmd } from '@/lib/calculations/utils/held-back-ira';
import { analyzeBreakEven } from '@/lib/calculations/analysis/breakeven';
import { runSensitivityAnalysis } from '@/lib/calculations/analysis/sensitivity';
import { analyzeWidowPenaltyFromProjection } from '@/lib/calculations/analysis/widow-penalty';
import { runSimulation, createSimulationInput, runGrowthSimulation, runGuaranteedIncomeSimulation } from '@/lib/calculations';
import { logCalculation } from '@/lib/audit/log';
import { isGuaranteedIncomeProduct, isGrowthProduct, type FormulaType } from '@/lib/config/products';
import { getClientCustomProduct } from '@/lib/products/repository';
import { getVisibleUserIds } from '@/lib/auth/visibleUserIds';
import type { BreakEvenAnalysis, SensitivityResult, WidowAnalysisResult } from '@/lib/calculations/analysis/types';

interface AnalysisResponse {
  breakeven: BreakEvenAnalysis | null;
  sensitivity: SensitivityResult | null;
  widow: WidowAnalysisResult | null;
}

/**
 * GET /api/clients/[id]/analysis
 * Returns advanced analysis results for a client
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  const supabase = await createClient();

  // Verify authentication
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Fetch client, scoped like the other client routes (platform-admin RLS
  // can read every client; this route is for the advisor's own workspace).
  const visibleUserIds = await getVisibleUserIds(supabase, user.id);
  const { data: client, error: clientError } = await supabase
    .from('clients')
    .select('*')
    .eq('id', id)
    .in('user_id', visibleUserIds)
    .single();

  if (clientError) {
    if (clientError.code === 'PGRST116') {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }
    return NextResponse.json({ error: clientError.message }, { status: 500 });
  }

  // Derive exact-DOB ages BEFORE the held-back / QLAC overlays (they read the
  // age), matching the projections route.
  const typedClient = withExactBirthDates(client as Client);

  // Track calculation time for audit
  const startTime = performance.now();

  // Dispatch to the correct engine based on product type so breakeven,
  // sensitivity and widow analysis all see the same numbers as the main
  // projection. Previously this always used runSimulation (legacy engine),
  // which produced misleading numbers for Growth FIA and GI products.
  // Custom product (if any) is loaded so the engine resolver overlays its
  // config on top of the system preset.
  const customProduct = typedClient.custom_product_id
    ? await getClientCustomProduct(typedClient.user_id, typedClient.custom_product_id)
    : null;
  const formulaType = typedClient.blueprint_type as FormulaType;
  const isGI = formulaType && isGuaranteedIncomeProduct(formulaType);
  const isGrowth = formulaType && isGrowthProduct(formulaType);

  const runEngine = (client: Client) => {
    const input = createSimulationInput(client, customProduct);
    return isGI
      ? runGuaranteedIncomeSimulation(input)
      : isGrowth
        ? runGrowthSimulation(input)
        : runSimulation(input);
  };

  // Same pre-sim overlays as the projections route (held-back IRA RMDs into
  // ordinary income, then the QLAC carve-out + payouts) so breakeven and the
  // widow re-price see the strategy the report shows. Strategy side always
  // holds the QLAC; the baseline only when the client already owns it —
  // otherwise the do-nothing side is re-run on the full IRA. No-ops without
  // either feature.
  const clientForSim = applyHeldBackIraRmd(typedClient);
  const { baselineClient, strategyClient, qlacStrategyOnly } = resolveQlacSides(clientForSim);
  const strategyResult = runEngine(strategyClient);
  const baseResult = qlacStrategyOnly
    ? { ...strategyResult, baseline: runEngine(baselineClient).baseline }
    : strategyResult;
  applyQlacToResult(typedClient, baseResult);

  const response: AnalysisResponse = {
    breakeven: null,
    sensitivity: null,
    widow: null,
  };

  // Breakeven analysis — operates on whichever engine's baseline/formula we ran.
  // Pass client's heir tax rate so the legacy-to-heirs adjustment matches what
  // the dashboard WealthChart is drawing; otherwise stat card + chart disagree.
  response.breakeven = analyzeBreakEven(
    baseResult.baseline,
    baseResult.formula,
    typedClient.heir_tax_rate ?? 40,
  );

  // Run sensitivity analysis if enabled (legacy analyzer — known to use the
  // standard engine; accurate for legacy clients only)
  if (typedClient.sensitivity && !isGI && !isGrowth) {
    response.sensitivity = runSensitivityAnalysis(typedClient);
  }

  // Widow analysis: re-prices the strategy projection year-by-year using Single
  // brackets + the smaller standard deduction, with the surviving spouse's SS
  // check (the larger of the two). Every engine uses the projection-based path
  // so the card sees the same product math as the main report. (The old
  // standalone analyzer used for standard clients restarted the survivor from
  // TODAY's balances at the death year, kept only the primary's SS check and
  // read the deprecated ss_spouse field — it disagreed with the projection.)
  //
  // v90: the Roth engines themselves file Single from the first death
  // (utils/widow.ts), so their projection is already the survivor's. The card's
  // "married" comparator must be the counterfactual where both spouses live —
  // the same strategy re-run with widow modeling off — or it would re-price
  // single against single and show $0. The GI engine doesn't model the switch
  // yet, so its projection IS married.
  if (
    typedClient.widow_analysis &&
    typedClient.filing_status === 'married_filing_jointly'
  ) {
    try {
      const marriedFormula = isGI
        ? baseResult.formula
        : runEngine({ ...strategyClient, widow_analysis: false }).formula;
      response.widow = analyzeWidowPenaltyFromProjection({
        client: typedClient,
        formulaYears: marriedFormula,
        // Roth engines: the survivor projection already carries the exact
        // survivor SS (the larger check, each spouse's own claim age + COLA).
        survivorSsByYear: isGI
          ? undefined
          : new Map(baseResult.formula.map((y) => [y.year, y.ssIncome])),
      });
    } catch (err) {
      console.error('[Analysis] Widow analysis error:', err);
      // Don't fail the whole request, just return null
    }
  }

  // Calculate duration and log to audit
  const durationMs = performance.now() - startTime;
  logCalculation(supabase, typedClient, baseResult, durationMs);

  return NextResponse.json(response);
}
