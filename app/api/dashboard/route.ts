import { createClient } from "@/lib/supabase/server";
import { NextResponse } from "next/server";
import { ALL_PRODUCTS } from "@/lib/config/products";
import { getEffectivePlan } from "@/lib/usage";
import { getPlanLimits } from "@/lib/config/plans";
import { getVisibleUserIds } from "@/lib/auth/visibleUserIds";
import { fetchLatestProjections, fetchProjectionColumnsByIds } from "@/lib/projections/latest";
import type { Client } from "@/lib/types/client";
import type { ProjectionSummary, ConversionPipelineItem } from "@/lib/types/dashboard";
import type { YearlyResult } from "@/lib/calculations/types";

interface ProjectionRow {
  id: string;
  client_id: string;
  baseline_final_net_worth: number;
  blueprint_final_net_worth: number;
  blueprint_final_roth: number;
  blueprint_final_traditional: number;
  total_tax_savings: number;
  heir_benefit: number;
  gi_tax_free_wealth_created: number | null;
  blueprint_years: YearlyResult[] | null;
  created_at: string;
}

/**
 * GET /api/dashboard - Fetch all dashboard data in 2 queries
 * Returns clients, slim projections, and pre-computed pipeline data
 */
export async function GET() {
  const supabase = await createClient();

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Fetch plan, usage, clients, and projections in parallel
  const { plan } = await getEffectivePlan(user.id);
  const limits = getPlanLimits(plan);
  const now = new Date().toISOString();

  // Same scoping as /api/clients — platform admins do NOT see other
  // advisors' dashboard data; on a team, the Owner (and members with "See all
  // team clients") see every teammate's, everyone else only their own. Without
  // this filter, the support-centre admin RLS leaks every client/projection
  // into every admin's home dashboard.
  const visibleUserIds = await getVisibleUserIds(supabase, user.id);

  // Projections: scalar columns for the latest row per client first, then the
  // blueprint_years JSONB for just those rows (the pipeline needs it). Selecting
  // blueprint_years across the whole append-only history is what made this
  // endpoint slow.
  const loadLatestProjections = async (): Promise<ProjectionRow[]> => {
    const latest = await fetchLatestProjections<Omit<ProjectionRow, "blueprint_years">>(
      supabase,
      { userIds: visibleUserIds },
      "id, client_id, baseline_final_net_worth, blueprint_final_net_worth, blueprint_final_roth, blueprint_final_traditional, total_tax_savings, heir_benefit, gi_tax_free_wealth_created, created_at",
    );
    const rows = Array.from(latest.values());
    const years = await fetchProjectionColumnsByIds<{ id: string; blueprint_years: YearlyResult[] | null }>(
      supabase,
      rows.map((p) => p.id),
      "id, blueprint_years",
    );
    const yearsById = new Map(years.map((y) => [y.id, y.blueprint_years]));
    return rows.map((p) => ({ ...p, blueprint_years: yearsById.get(p.id) ?? null }));
  };

  const [clientsResult, projectionsResult, usageResult] = await Promise.all([
    supabase
      .from("clients")
      .select("*")
      .in("user_id", visibleUserIds)
      .order("created_at", { ascending: false }),
    loadLatestProjections().then(
      (data) => ({ data, error: null }),
      (error: { message: string }) => ({ data: null, error }),
    ),
    supabase
      .from("usage")
      .select("scenario_runs, pdf_exports")
      .eq("user_id", user.id)
      .gte("period_end", now)
      .order("period_start", { ascending: false })
      .limit(1)
      .single(),
  ]);

  if (clientsResult.error) {
    console.error("Error fetching clients:", clientsResult.error);
    return NextResponse.json({ error: clientsResult.error.message }, { status: 500 });
  }

  if (projectionsResult.error) {
    console.error("Error fetching projections:", projectionsResult.error);
    return NextResponse.json({ error: projectionsResult.error.message }, { status: 500 });
  }

  const clients: Client[] = clientsResult.data ?? [];
  // Already the latest projection per client_id
  const projectionMap = new Map<string, ProjectionRow>();
  for (const p of projectionsResult.data ?? []) {
    projectionMap.set(p.client_id, p);
  }

  // Build client lookup for pipeline
  const clientMap = new Map<string, Client>();
  for (const c of clients) {
    clientMap.set(c.id, c);
  }

  // Compute conversion pipeline from blueprint_years
  const pipeline: ConversionPipelineItem[] = [];
  const currentCalendarYear = new Date().getFullYear();

  for (const [clientId, proj] of projectionMap) {
    const client = clientMap.get(clientId);
    if (!client || !proj.blueprint_years || !Array.isArray(proj.blueprint_years)) continue;

    const years = proj.blueprint_years as YearlyResult[];
    const conversionYears = years.filter(y => y.conversionAmount > 0);
    if (conversionYears.length === 0) continue;

    const firstConversionYear = conversionYears[0].year;
    const lastConversionYear = conversionYears[conversionYears.length - 1].year;
    const totalYears = lastConversionYear - firstConversionYear + 1;

    // Determine how many years have elapsed
    const yearsElapsed = Math.max(0, currentCalendarYear - firstConversionYear + 1);
    const currentYear = Math.min(yearsElapsed, totalYears);
    const isComplete = yearsElapsed >= totalYears;

    // Get remaining IRA balance at current year (or last conversion year if complete)
    const targetYear = isComplete ? lastConversionYear : currentCalendarYear;
    const targetYearData = years.find(y => y.year === targetYear);
    const remainingAmount = targetYearData?.traditionalBalance ?? 0;

    const productConfig = ALL_PRODUCTS[client.blueprint_type as keyof typeof ALL_PRODUCTS];

    pipeline.push({
      clientId,
      clientName: client.name,
      productLabel: productConfig?.label ?? client.blueprint_type,
      currentYear,
      totalYears,
      remainingAmount,
      percentComplete: totalYears > 0 ? Math.round((currentYear / totalYears) * 100) : 100,
      isComplete,
    });
  }

  // Strip blueprint_years from projections before sending to client
  const projections: ProjectionSummary[] = Array.from(projectionMap.values()).map(p => ({
    client_id: p.client_id,
    baseline_final_net_worth: p.baseline_final_net_worth,
    blueprint_final_net_worth: p.blueprint_final_net_worth,
    blueprint_final_roth: p.blueprint_final_roth,
    blueprint_final_traditional: p.blueprint_final_traditional,
    total_tax_savings: p.total_tax_savings,
    heir_benefit: p.heir_benefit,
    gi_tax_free_wealth_created: p.gi_tax_free_wealth_created,
  }));

  const usage = {
    scenarios: { used: usageResult.data?.scenario_runs ?? 0, limit: limits.scenarioRuns },
    clients: { used: clients.length, limit: limits.clients },
    exports: { used: usageResult.data?.pdf_exports ?? 0, limit: limits.pdfExports },
  };

  return NextResponse.json({ clients, projections, pipeline, usage });
}
