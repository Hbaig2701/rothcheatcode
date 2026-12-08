/**
 * Workspace roles and permissions (Dec 2026).
 *
 * A workspace = one Owner (the paying account, profiles.team_owner_id IS NULL)
 * plus the active rows in team_members where team_owner_id = owner.
 *
 *   Owner  — sees, edits and deletes every client in the workspace; the only
 *            one who can change roles and permissions.
 *   Admin  — role defaults: all permissions on (sees everyone's clients).
 *   User   — role defaults: own clients only.
 *
 * Every member always has full control of the clients they created. The
 * toggles below only widen access to teammates' clients, plus export and team
 * management. team_members.permissions holds per-person overrides; NULL or a
 * missing key means "use the role default".
 *
 * MIRRORED IN SQL: public.team_can_access() in
 * supabase/migrations/20261208120000_team_roles_permissions.sql enforces the
 * same rules in RLS. Change both together.
 */
import { createAdminClient } from "@/lib/supabase/admin";

import {
  OWNER_PERMISSIONS,
  normalizeMemberRole,
  resolvePermissions,
  type Permissions,
  type TeamRole,
} from "@/lib/auth/team-access-shared";

export * from "@/lib/auth/team-access-shared";

export interface WorkspaceContext {
  userId: string;
  ownerId: string;
  role: TeamRole;
  permissions: Permissions;
  /** user ids of the owner + every active member (includes the viewer). */
  workspaceUserIds: string[];
  /** team_members.id of the viewer's row (null for the owner). */
  membershipId: string | null;
}

/**
 * Resolve the viewer's workspace, role and effective permissions. A member
 * whose membership is no longer active (removed, or a stale team_owner_id) is
 * treated as an Owner of their own solo workspace — they keep their own
 * clients and nothing else.
 */
export async function getWorkspaceContext(userId: string): Promise<WorkspaceContext> {
  const admin = createAdminClient();
  const { data: profile } = await admin
    .from("profiles")
    .select("team_owner_id")
    .eq("id", userId)
    .maybeSingle();

  const teamOwnerId = (profile?.team_owner_id as string | null) ?? null;

  if (teamOwnerId && teamOwnerId !== userId) {
    const query = (cols: string) =>
      admin
        .from("team_members")
        .select(cols)
        .eq("team_owner_id", teamOwnerId)
        .eq("member_user_id", userId)
        .eq("status", "active")
        .maybeSingle<{ id: string; role: string; permissions?: unknown }>();
    let { data: membership, error } = await query("id, role, permissions");
    // Before the 20261208120000 migration adds the column: fall back to role
    // defaults rather than misreading the member as a solo account.
    if (error) ({ data: membership } = await query("id, role"));
    if (membership) {
      const role = normalizeMemberRole(membership.role);
      return {
        userId,
        ownerId: teamOwnerId,
        role,
        permissions: resolvePermissions(role, membership.permissions ?? null),
        workspaceUserIds: await activeWorkspaceUserIds(teamOwnerId),
        membershipId: membership.id,
      };
    }
  }

  return {
    userId,
    ownerId: userId,
    role: "owner",
    permissions: { ...OWNER_PERMISSIONS },
    workspaceUserIds: await activeWorkspaceUserIds(userId),
    membershipId: null,
  };
}

async function activeWorkspaceUserIds(ownerId: string): Promise<string[]> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("team_members")
    .select("member_user_id")
    .eq("team_owner_id", ownerId)
    .eq("status", "active")
    .not("member_user_id", "is", null);
  const ids = new Set<string>([ownerId]);
  for (const row of data ?? []) if (row.member_user_id) ids.add(row.member_user_id as string);
  return [...ids];
}

export type ClientAction = "view" | "edit" | "delete";

/** user_ids whose clients the viewer may act on. Always includes the viewer. */
export function accessibleUserIds(ctx: WorkspaceContext, action: ClientAction = "view"): string[] {
  const allowed =
    ctx.role === "owner" ||
    (action === "view" && ctx.permissions.view_all_clients) ||
    (action === "edit" && ctx.permissions.edit_all_clients) ||
    (action === "delete" && ctx.permissions.delete_all_clients);
  if (!allowed) return [ctx.userId];
  return [...new Set([ctx.userId, ...ctx.workspaceUserIds])];
}

/** Can the viewer see the Team page (all advisors' clients and reports)? */
export function canViewTeam(ctx: WorkspaceContext): boolean {
  return ctx.workspaceUserIds.length > 1 && (ctx.role === "owner" || ctx.permissions.view_all_clients);
}

/** Display name per user id: first + last name from Settings, else email. */
export async function getAdvisorNames(userIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (userIds.length === 0) return out;
  const admin = createAdminClient();
  const [{ data: settings }, { data: profiles }] = await Promise.all([
    admin.from("user_settings").select("user_id, first_name, last_name").in("user_id", userIds),
    admin.from("profiles").select("id, email").in("id", userIds),
  ]);
  for (const p of profiles ?? []) if (p.email) out.set(p.id as string, p.email as string);
  for (const s of settings ?? []) {
    const name = [s.first_name, s.last_name].filter(Boolean).join(" ").trim();
    if (name) out.set(s.user_id as string, name);
  }
  return out;
}
