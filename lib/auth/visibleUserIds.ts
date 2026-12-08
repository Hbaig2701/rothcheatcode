import type { SupabaseClient } from "@supabase/supabase-js";
import { getWorkspaceContext, accessibleUserIds, type ClientAction } from "@/lib/auth/team-access";

/**
 * The set of user_ids whose clients (and projections) the viewer may act on
 * through `/api/clients/...` endpoints. Always includes the viewer themself.
 *
 *   Owner           — every active member of their workspace.
 *   Admin / User    — teammates too only if their permissions allow the
 *                     action (see lib/auth/team-access.ts).
 *
 * NOT used for admin support-centre lookups — those bypass this and rely on
 * the dedicated "Admins can view all clients" RLS policy directly. Mixing
 * the two paths is what caused the Sharon Veasie leak (admins seeing other
 * advisors' clients on their own dashboard).
 */
export async function getVisibleUserIds(
  // Kept for call-site compatibility; team rows are read with the admin client
  // because RLS doesn't let a member list their teammates.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  _supabase: SupabaseClient<any, "public", any>,
  viewerUserId: string,
  action: ClientAction = "view",
): Promise<string[]> {
  const ctx = await getWorkspaceContext(viewerUserId);
  return accessibleUserIds(ctx, action);
}

/**
 * Why an edit/delete/duplicate on a client found no row: the viewer can SEE
 * the client (a teammate's) but lacks the permission → 403 with a reason;
 * otherwise it simply isn't theirs → 404. Without this the UI said "Client
 * not found" for a client that was right there on screen.
 */
export async function clientDeniedReason(
  viewerUserId: string,
  clientId: string,
  verb: "edit" | "delete" | "duplicate",
): Promise<{ status: 403 | 404; error: string }> {
  const { createAdminClient } = await import("@/lib/supabase/admin");
  const ctx = await getWorkspaceContext(viewerUserId);
  const { data } = await createAdminClient()
    .from("clients")
    .select("id")
    .eq("id", clientId)
    .in("user_id", accessibleUserIds(ctx, "view"))
    .maybeSingle();
  if (!data) return { status: 404, error: "Client not found" };
  return {
    status: 403,
    error: `You don't have permission to ${verb} a teammate's client. Ask your workspace owner to change your permissions.`,
  };
}
