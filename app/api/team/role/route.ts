import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getWorkspaceContext } from "@/lib/auth/team-access";

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { memberId, role } = await request.json();

  if (!memberId || !role || !["user", "admin"].includes(role)) {
    return NextResponse.json({ error: "Invalid parameters" }, { status: 400 });
  }

  // Only the workspace Owner changes roles (and permissions).
  const ctx = await getWorkspaceContext(user.id);
  if (ctx.role !== "owner") {
    return NextResponse.json(
      { error: "Only the workspace owner can change roles" },
      { status: 403 }
    );
  }
  const teamOwnerId = user.id;

  const admin = createAdminClient();

  // Verify this member belongs to the team
  const { data: member } = await admin
    .from("team_members")
    .select("id, member_user_id")
    .eq("id", memberId)
    .eq("team_owner_id", teamOwnerId)
    .single();

  if (!member) {
    return NextResponse.json({ error: "Member not found" }, { status: 404 });
  }

  const { error } = await admin
    .from("team_members")
    .update({ role, permissions: null }) // new role starts from its defaults
    .eq("id", memberId)
    .eq("team_owner_id", teamOwnerId);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  return NextResponse.json({ success: true });
}
