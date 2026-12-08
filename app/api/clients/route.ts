import { createClient } from "@/lib/supabase/server";
import { NextRequest, NextResponse } from "next/server";
import { clientFullSchema } from "@/lib/validations/client";
import { checkClientLimit } from "@/lib/usage";
import { isGuaranteedIncomeProduct } from "@/lib/config/products";
import { translateDbError } from "@/lib/utils/db-errors";
import { withExactBirthDates } from "@/lib/calculations/utils/age";
import { fetchLatestProjections, fetchFinalIraBasis, DELTA_COLUMNS, type DeltaProjectionRow } from "@/lib/projections/latest";
import { heirTaxableIra } from "@/lib/calculations/utils/heir-tax";
import { getVisibleUserIds } from "@/lib/auth/visibleUserIds";
import { getAdvisorNames } from "@/lib/auth/team-access";

// GET /api/clients - List all clients for the authenticated user
export async function GET(request: NextRequest) {
  const supabase = await createClient();

  // CRITICAL: Use getUser() NOT getSession() for secure server-side auth
  const { data: { user }, error: authError } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // The user_ids whose clients this viewer may see (own, plus teammates' for
  // the Owner and members with view_all_clients). Explicit filter is required
  // because the support-centre admin RLS lets platform admins SELECT every
  // client — without it an admin's own dashboard would surface every
  // advisor's clients (the Sharon Veasie bug).
  const visibleUserIds = await getVisibleUserIds(supabase, user.id);

  // Fetch clients and latest projections in parallel
  const [clientsResult, latestProjections] = await Promise.all([
    supabase
      .from("clients")
      .select("*")
      .in("user_id", visibleUserIds)
      .order("created_at", { ascending: false }),
    fetchLatestProjections<DeltaProjectionRow>(supabase, { userIds: visibleUserIds }, DELTA_COLUMNS)
      .catch((error) => {
        // Deltas are decoration on the list — a projection read failure
        // shouldn't block the advisor from seeing their clients.
        console.error("Error fetching projections:", error);
        return new Map<string, DeltaProjectionRow>();
      }),
  ]);

  if (clientsResult.error) {
    console.error("Error fetching clients:", clientsResult.error);
    return NextResponse.json({ error: clientsResult.error.message }, { status: 500 });
  }

  // Count rows per name BEFORE dedup so we can surface a scenario count
  // on the list/grid views. (Duplicates with the same name are treated as
  // sibling scenarios — see app/api/clients/[id]/scenarios/route.ts.)
  // Scenarios group by advisor + name: an Owner sees every teammate's
  // clients, and two advisors' "John Smith" are different people.
  const groupKey = (c: { user_id: string; name: string }) => `${c.user_id}\u0000${c.name}`;
  const scenarioCountByName = new Map<string, number>();
  for (const c of clientsResult.data ?? []) {
    scenarioCountByName.set(groupKey(c), (scenarioCountByName.get(groupKey(c)) ?? 0) + 1);
  }

  let clients = clientsResult.data ?? [];

  // Group by name to only show ONE client card per name (treating duplicates as scenarios)
  // We keep the initially created client as the primary access point for that client group
  if (clients.length > 0) {
    // Sort oldest first so the original client is processed first
    const oldestFirst = [...clients].sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    );
    const uniqueMap = new Map();
    for (const c of oldestFirst) {
      if (!uniqueMap.has(groupKey(c))) {
        uniqueMap.set(groupKey(c), c);
      }
    }
    // Re-sort back to newest-first based on original creation date
    clients = Array.from(uniqueMap.values()).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
  }

  // Build per-client delta map from latest projection
  const deltaMap = new Map<string, number>();
  // Final after-tax IRA basis (inherited untaxed) — fetched only for the few
  // clients that have basis, so the badge matches the report.
  const basisClientIds = new Set((clientsResult.data ?? []).filter(c => (c.ira_basis ?? 0) > 0).map(c => c.id));
  const finalBasis = await fetchFinalIraBasis(
    supabase,
    [...latestProjections.values()].filter(p => basisClientIds.has(p.client_id)).map(p => p.id),
  ).catch((error) => {
    console.error("Error fetching final IRA basis:", error);
    return new Map<string, { baseline: number; blueprint: number }>();
  });
  {
    for (const p of latestProjections.values()) {
      if (p.baseline_final_net_worth > 0) {
        // Find the client to check product type
        const client = clients.find(c => c.id === p.client_id);
        if (client) {
          if (isGuaranteedIncomeProduct(client.blueprint_type) && p.gi_tax_free_wealth_created != null) {
            deltaMap.set(p.client_id, Math.round(
              (p.gi_tax_free_wealth_created / p.baseline_final_net_worth) * 100
            ));
          } else {
            // Robust Growth Calculation matching frontend
            // Lifetime Wealth = net legacy on both sides (apples-to-apples).
            const heirTaxRate = (client.heir_tax_rate ?? 40) / 100;

            // Baseline
            const baseHeirTax = Math.round((heirTaxableIra(p.baseline_final_traditional, finalBasis.get(p.id)?.baseline) + (p.baseline_final_qlac_death_benefit ?? 0)) * heirTaxRate);
            const baseLifetime = p.baseline_final_net_worth - baseHeirTax;

            // Strategy
            const blueHeirTax = Math.round((heirTaxableIra(p.blueprint_final_traditional, finalBasis.get(p.id)?.blueprint) + (p.blueprint_final_qlac_death_benefit ?? 0)) * heirTaxRate);
            const blueLifetime = p.blueprint_final_net_worth - blueHeirTax;
            
            const diff = blueLifetime - baseLifetime;
            const pct = baseLifetime !== 0 ? diff / Math.abs(baseLifetime) : 0;
            
            deltaMap.set(p.client_id, Math.round(pct * 100));
          }
        }
      }
    }
  }

  const advisorNames = visibleUserIds.length > 1 ? await getAdvisorNames(visibleUserIds) : null;

// Helper to filter out legacy federal_bracket values (e.g., "auto", "22", "24")
const extractScenarioName = (val: any) => {
  if (!val || typeof val !== "string") return null;
  if (val === "auto") return null;
  if (!isNaN(Number(val)) && Number(val) <= 100) return null;
  return val;
};
  const clientsWithDelta = clients.map(c => ({
    ...withExactBirthDates(c),
    scenario_name: extractScenarioName(c.federal_bracket),
    delta: deltaMap.get(c.id) ?? null,
    scenario_count: scenarioCountByName.get(groupKey(c)) ?? 1,
    // Shown on team workspaces so the Owner/Admins can tell whose client it is.
    advisor_name: advisorNames ? advisorNames.get(c.user_id) ?? null : null,
  }));

  return NextResponse.json(clientsWithDelta);
}

// POST /api/clients - Create a new client
export async function POST(request: NextRequest) {
  const supabase = await createClient();

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Check client limit
  const clientLimit = await checkClientLimit(user.id);
  if (!clientLimit.allowed) {
    return NextResponse.json(
      {
        error: "Client limit reached",
        message: `You've reached your limit of ${clientLimit.limit} clients. Upgrade to Pro for unlimited clients.`,
        current: clientLimit.current,
        limit: clientLimit.limit,
        showUpgrade: true,
      },
      { status: 403 }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // Validate request body with Zod
  const parsed = clientFullSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  // Map scenario_name to federal_bracket (DB column is NOT NULL, default to "auto")
  const { scenario_name, ...clientData } = parsed.data;

  // Insert client with user_id from authenticated user
  const { data, error } = await supabase
    .from("clients")
    .insert({ ...clientData, federal_bracket: scenario_name || clientData.federal_bracket || "auto", user_id: user.id })
    .select()
    .single();

  if (error) {
    console.error("Error creating client:", error);
    const friendly = translateDbError(error);
    const status = error.code?.startsWith("23") ? 400 : 500;
    return NextResponse.json({ error: friendly }, { status });
  }

  return NextResponse.json(data, { status: 201 });
}
