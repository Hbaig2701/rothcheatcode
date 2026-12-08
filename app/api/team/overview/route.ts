import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getWorkspaceContext, canViewTeam, getAdvisorNames, accessibleUserIds } from "@/lib/auth/team-access";

export const dynamic = "force-dynamic";

/**
 * GET /api/team/overview — everything the Team page needs, for the Owner and
 * members with "See all team clients":
 *   advisors — owner + active members with client/report counts, last activity
 *   clients  — one row per client (scenarios grouped by advisor + name)
 *   reports  — generated PDF reports across the workspace (newest first)
 */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const ctx = await getWorkspaceContext(user.id);
  if (!canViewTeam(ctx)) {
    return NextResponse.json({ error: "You don't have access to the team view" }, { status: 403 });
  }

  const ids = ctx.workspaceUserIds;
  const admin = createAdminClient();

  const [names, membersRes, clientsRes, reportsRes, loginsRes, profilesRes] = await Promise.all([
    getAdvisorNames(ids),
    admin
      .from("team_members")
      .select("member_user_id, role")
      .eq("team_owner_id", ctx.ownerId)
      .eq("status", "active"),
    admin
      .from("clients")
      .select("id, user_id, name, product_name, carrier_name, blueprint_type, qualified_account_value, created_at, updated_at")
      .in("user_id", ids)
      .order("created_at", { ascending: true })
      .limit(10000),
    admin
      .from("report_history")
      .select("id, user_id, client_id, client_name, report_type, file_name, file_size, created_at")
      .in("user_id", ids)
      .order("created_at", { ascending: false })
      .limit(2000),
    admin
      .from("login_log")
      .select("user_id, created_at")
      .in("user_id", ids)
      .order("created_at", { ascending: false })
      .limit(5000),
    admin.from("profiles").select("id, email").in("id", ids),
  ]);

  const roleById = new Map<string, string>([[ctx.ownerId, "owner"]]);
  for (const m of membersRes.data ?? []) if (m.member_user_id) roleById.set(m.member_user_id as string, m.role === "admin" ? "admin" : "user");
  const emailById = new Map((profilesRes.data ?? []).map((p) => [p.id as string, (p.email as string) ?? null]));

  // Group scenarios: one row per advisor + client name (oldest is primary).
  type ClientRow = NonNullable<typeof clientsRes.data>[number];
  const groups = new Map<string, { primary: ClientRow; scenarios: number; lastUpdated: string; ids: string[] }>();
  for (const c of clientsRes.data ?? []) {
    const key = `${c.user_id}\u0000${c.name}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { primary: c, scenarios: 1, lastUpdated: c.updated_at ?? c.created_at, ids: [c.id] });
    else {
      g.scenarios += 1;
      g.ids.push(c.id);
      const u = c.updated_at ?? c.created_at;
      if (u > g.lastUpdated) g.lastUpdated = u;
    }
  }
  const groupByClientId = new Map<string, string>();
  for (const [key, g] of groups) for (const id of g.ids) groupByClientId.set(id, key);

  const reports = (reportsRes.data ?? []).map((r) => {
    const g = r.client_id ? groups.get(groupByClientId.get(r.client_id) ?? "") : undefined;
    return {
      ...r,
      advisor_id: r.user_id,
      product: g ? g.primary.product_name || null : null,
      client_primary_id: g ? g.primary.id : r.client_id,
    };
  });

  const reportsByClientKey = new Map<string, { count: number; last: string | null }>();
  for (const r of reportsRes.data ?? []) {
    const key = r.client_id ? groupByClientId.get(r.client_id) : undefined;
    if (!key) continue;
    const cur = reportsByClientKey.get(key) ?? { count: 0, last: null };
    cur.count += 1;
    if (!cur.last || r.created_at > cur.last) cur.last = r.created_at;
    reportsByClientKey.set(key, cur);
  }

  const clients = [...groups.entries()]
    .map(([key, g]) => ({
      id: g.primary.id,
      name: g.primary.name,
      advisor_id: g.primary.user_id,
      product: g.primary.product_name || null,
      carrier: g.primary.carrier_name || null,
      qualified_account_value: g.primary.qualified_account_value ?? null,
      scenario_count: g.scenarios,
      created_at: g.primary.created_at,
      last_updated: g.lastUpdated,
      report_count: reportsByClientKey.get(key)?.count ?? 0,
      last_report_at: reportsByClientKey.get(key)?.last ?? null,
    }))
    .sort((a, b) => b.last_updated.localeCompare(a.last_updated));

  const lastActive = new Map<string, string>();
  for (const l of loginsRes.data ?? []) if (!lastActive.has(l.user_id as string)) lastActive.set(l.user_id as string, l.created_at as string);

  const advisors = ids.map((id) => {
    const theirClients = clients.filter((c) => c.advisor_id === id);
    const theirReports = (reportsRes.data ?? []).filter((r) => r.user_id === id);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString();
    return {
      user_id: id,
      name: names.get(id) ?? emailById.get(id) ?? "Unknown",
      email: emailById.get(id) ?? null,
      role: roleById.get(id) ?? "user",
      is_you: id === user.id,
      client_count: theirClients.length,
      new_clients_30d: theirClients.filter((c) => c.created_at >= thirtyDaysAgo).length,
      report_count: theirReports.length,
      reports_30d: theirReports.filter((r) => r.created_at >= thirtyDaysAgo).length,
      last_report_at: theirReports[0]?.created_at ?? null,
      last_active_at: lastActive.get(id) ?? null,
    };
  });

  return NextResponse.json({
    viewer: {
      role: ctx.role,
      canReassign: accessibleUserIds(ctx, "edit").length > 1,
      canExport: ctx.permissions.export_reports,
    },
    advisors,
    clients,
    reports,
    reportsTruncated: (reportsRes.data ?? []).length >= 2000,
  });
}
