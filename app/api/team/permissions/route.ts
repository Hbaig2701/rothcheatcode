import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  getWorkspaceContext,
  normalizeMemberRole,
  resolvePermissions,
  sanitizePermissions,
  ROLE_DEFAULTS,
  PERMISSION_KEYS,
} from "@/lib/auth/team-access";

/**
 * POST /api/team/permissions — Owner sets one member's permission toggles.
 * Body: { memberId, permissions: Partial<Permissions> } or { memberId, reset: true }.
 * Only keys that differ from the member's role default are stored, so a later
 * change to the defaults still reaches members nobody customised.
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const ctx = await getWorkspaceContext(user.id);
  if (ctx.role !== "owner") {
    return NextResponse.json({ error: "Only the workspace owner can change permissions" }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const memberId = body?.memberId;
  if (!memberId || typeof memberId !== "string") {
    return NextResponse.json({ error: "memberId is required" }, { status: 400 });
  }

  const admin = createAdminClient();
  const { data: member } = await admin
    .from("team_members")
    .select("id, role, permissions")
    .eq("id", memberId)
    .eq("team_owner_id", user.id)
    .neq("status", "removed")
    .maybeSingle();
  if (!member) return NextResponse.json({ error: "Member not found" }, { status: 404 });

  const role = normalizeMemberRole(member.role as string);
  let stored: Record<string, boolean> | null = null;
  if (!body.reset) {
    const merged = { ...resolvePermissions(role, member.permissions), ...sanitizePermissions(body.permissions) };
    const effective = resolvePermissions(role, merged);
    const overrides: Record<string, boolean> = {};
    for (const key of PERMISSION_KEYS) {
      if (effective[key] !== ROLE_DEFAULTS[role][key]) overrides[key] = effective[key];
    }
    stored = Object.keys(overrides).length > 0 ? overrides : null;
  }

  const { error } = await admin.from("team_members").update({ permissions: stored }).eq("id", memberId);
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  return NextResponse.json({ success: true, permissions: resolvePermissions(role, stored) });
}
