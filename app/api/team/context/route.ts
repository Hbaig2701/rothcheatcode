import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getWorkspaceContext, canViewTeam } from "@/lib/auth/team-access";

/** GET /api/team/context — the viewer's workspace role and permissions (UI gating). */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const ctx = await getWorkspaceContext(user.id);
  return NextResponse.json({
    role: ctx.role,
    permissions: ctx.permissions,
    isTeam: ctx.workspaceUserIds.length > 1,
    canViewTeam: canViewTeam(ctx),
    canManageTeam: ctx.role === "owner" || ctx.permissions.manage_team,
  });
}
