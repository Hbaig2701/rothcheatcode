import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getWorkspaceContext, accessibleUserIds, getAdvisorNames } from "@/lib/auth/team-access";
import { transferClients } from "@/lib/team/transfer";

/**
 * POST /api/team/reassign — move a client (and all its scenarios) to another
 * advisor in the workspace. Body: { clientId, toUserId }.
 * Needs edit access to the current advisor's clients (Owner, or a member with
 * "Edit team clients"). Report PDFs stay with whoever generated them. A
 * custom product the client uses is copied into the new advisor's library.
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
    .select("id, name, user_id")
    .eq("id", clientId)
    .in("user_id", editable)
    .maybeSingle();
  if (!client) return NextResponse.json({ error: "Client not found" }, { status: 404 });
  if (client.user_id === toUserId) return NextResponse.json({ success: true, moved: 0 });

  // All scenarios of this client = same advisor + same name.
  const { data: siblings } = await admin
    .from("clients")
    .select("id")
    .eq("user_id", client.user_id)
    .eq("name", client.name);
  const ids = (siblings ?? []).map((s) => s.id as string);

  const names = await getAdvisorNames([client.user_id as string]);
  try {
    const result = await transferClients({
      fromUserId: client.user_id as string,
      toUserId,
      clientIds: ids,
      fromLabel: names.get(client.user_id as string) ?? "previous advisor",
      onNameClash: "error",
    });
    return NextResponse.json({ success: true, moved: result.moved, productsCopied: result.productsCopied });
  } catch (e) {
    const status = (e as { status?: number }).status ?? 500;
    return NextResponse.json({ error: (e as Error).message }, { status });
  }
}
