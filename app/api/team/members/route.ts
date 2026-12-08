import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getTeamAdminContext } from "@/lib/usage";
import { getWorkspaceContext, resolvePermissions, getAdvisorNames } from "@/lib/auth/team-access";

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Whose team to show: the Owner's own, or their owner's for members who
  // manage the team. Anyone else gets nothing.
  let teamOwnerId = user.id;
  const adminCtx = await getTeamAdminContext(user.id);
  if (adminCtx) {
    teamOwnerId = adminCtx.teamOwnerId;
  } else {
    const ctx = await getWorkspaceContext(user.id);
    if (ctx.role !== "owner") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
  }

  const admin = createAdminClient();
  const { data: members, error } = await admin
    .from("team_members")
    .select("*")
    .eq("team_owner_id", teamOwnerId)
    .neq("status", "removed")
    .order("invited_at", { ascending: false });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const names = await getAdvisorNames([
    teamOwnerId,
    ...(members ?? []).map((m) => m.member_user_id).filter(Boolean),
  ] as string[]);

  return NextResponse.json({
    viewerIsOwner: teamOwnerId === user.id,
    owner: { user_id: teamOwnerId, name: names.get(teamOwnerId) ?? null },
    members: (members ?? []).map((m) => ({
      ...m,
      // An "active" row whose login was deleted (member_user_id is SET NULL on
      // auth-user delete) has no access at all but still showed as Active and
      // used a seat. Surface it so the Owner can remove it.
      status: m.status === "active" && !m.member_user_id ? "account deleted" : m.status,
      name: m.member_user_id ? names.get(m.member_user_id) ?? null : null,
      customized: !!m.permissions && Object.keys(m.permissions).length > 0,
      permissions: resolvePermissions(m.role, m.permissions),
    })),
  });
}
