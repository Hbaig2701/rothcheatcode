import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getWorkspaceContext, accessibleUserIds } from "@/lib/auth/team-access";

/**
 * POST /api/team/reassign — move a client (and all its scenarios) to another
 * advisor in the workspace. Body: { clientId, toUserId }.
 * Needs edit access to the current advisor's clients (Owner, or a member with
 * "Edit team clients"). Report PDFs stay with whoever generated them.
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await request.json().catch(() => null);
  const clientId = body?.clientId;
  const toUserId = body?.toUserId;
  if (typeof clientId !== "string" || typeof toUserId !== "string") {
    return NextResponse.json({ error: "clientId and toUserId are required" }, { status: 400 });
  }

  const ctx = await getWorkspaceContext(user.id);
  const editable = accessibleUserIds(ctx, "edit");
  if (editable.length <= 1) {
    return NextResponse.json({ error: "You don't have permission to reassign clients" }, { status: 403 });
  }
  if (!ctx.workspaceUserIds.includes(toUserId)) {
    return NextResponse.json({ error: "That advisor isn't an active member of this workspace" }, { status: 400 });
  }

  const admin = createAdminClient();
  const { data: client } = await admin
    .from("clients")
    .select("id, name, user_id, custom_product_id")
    .eq("id", clientId)
    .in("user_id", editable)
    .maybeSingle();
  if (!client) return NextResponse.json({ error: "Client not found" }, { status: 404 });
  if (client.user_id === toUserId) return NextResponse.json({ success: true, moved: 0 });

  // The new advisor must not already have a client with this exact name, or
  // the two would merge into one client's scenarios.
  const { count: clash } = await admin
    .from("clients")
    .select("id", { count: "exact", head: true })
    .eq("user_id", toUserId)
    .eq("name", client.name);
  if ((clash ?? 0) > 0) {
    return NextResponse.json(
      { error: `That advisor already has a client named "${client.name}". Rename one of them first.` },
      { status: 409 },
    );
  }

  // All scenarios of this client = same advisor + same name.
  const { data: siblings } = await admin
    .from("clients")
    .select("id, custom_product_id")
    .eq("user_id", client.user_id)
    .eq("name", client.name);
  const ids = (siblings ?? []).map((s) => s.id as string);

  // Custom products belong to an advisor; the new advisor can't load the old
  // one's product, so the client's numbers would silently change. Block it.
  if ((siblings ?? []).some((s) => s.custom_product_id)) {
    return NextResponse.json(
      { error: "This client uses a custom product from the current advisor's library, so it can't be moved yet. Switch it to a standard product first." },
      { status: 409 },
    );
  }

  const { error } = await admin.from("clients").update({ user_id: toUserId }).in("id", ids);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  // The projection cache is keyed by the client's advisor.
  await admin.from("projections").update({ user_id: toUserId }).in("client_id", ids);

  return NextResponse.json({ success: true, moved: ids.length });
}
