import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getTeamAdminContext } from "@/lib/usage";
import { getWorkspaceContext, getAdvisorNames } from "@/lib/auth/team-access";
import { transferClients } from "@/lib/team/transfer";

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { memberId, keepClients } = await request.json();

  if (!memberId) {
    return NextResponse.json(
      { error: "Member ID required" },
      { status: 400 }
    );
  }

  // Determine the team owner: either this user or their team owner (if admin)
  let teamOwnerId = user.id;
  const adminCtx = await getTeamAdminContext(user.id);
  if (adminCtx) {
    teamOwnerId = adminCtx.teamOwnerId;
  } else {
    const ctx = await getWorkspaceContext(user.id);
    if (ctx.role !== "owner") {
      return NextResponse.json(
        { error: "You don't have permission to remove team members" },
        { status: 403 }
      );
    }
  }

  const admin = createAdminClient();

  // Verify this member belongs to the team
  const { data: member } = await admin
    .from("team_members")
    .select("id, member_user_id, team_owner_id, role")
    .eq("id", memberId)
    .eq("team_owner_id", teamOwnerId)
    .single();

  if (!member) {
    return NextResponse.json({ error: "Member not found" }, { status: 404 });
  }

  // Admin team members cannot remove the owner (owner isn't in team_members,
  // but guard against any edge case where member_user_id === teamOwnerId)
  if (adminCtx && member.member_user_id === teamOwnerId) {
    return NextResponse.json(
      { error: "You cannot remove the account owner" },
      { status: 403 }
    );
  }

  // Members who manage the team remove Users only; Admins are the Owner's call.
  if (adminCtx && member.role === "admin") {
    return NextResponse.json(
      { error: "Only the workspace owner can remove Admins" },
      { status: 403 }
    );
  }

  // Optionally keep the member's clients in the workspace by moving them to
  // the Owner first — otherwise they leave with the member and the Owner
  // loses sight of them.
  let moved = 0;
  let renamed: { from: string; to: string }[] = [];
  if (keepClients === true && member.member_user_id) {
    const { data: theirClients } = await admin
      .from("clients")
      .select("id")
      .eq("user_id", member.member_user_id);
    const names = await getAdvisorNames([member.member_user_id]);
    const result = await transferClients({
      fromUserId: member.member_user_id,
      toUserId: teamOwnerId,
      clientIds: (theirClients ?? []).map((c) => c.id as string),
      fromLabel: names.get(member.member_user_id) ?? "former member",
      onNameClash: "rename",
    });
    moved = result.moved;
    renamed = result.renamed;
  }

  // Update status to removed
  await admin
    .from("team_members")
    .update({ status: "removed" })
    .eq("id", memberId);

  // Clear team_owner_id on member's profile
  if (member.member_user_id) {
    await admin
      .from("profiles")
      .update({ team_owner_id: null })
      .eq("id", member.member_user_id);
  }

  return NextResponse.json({ success: true, moved, renamed });
}
