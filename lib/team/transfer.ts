/**
 * Move clients (with all their scenarios) from one advisor to another in the
 * same workspace. Used by Team → Reassign and by "remove member, keep their
 * clients". Callers authorize first; this uses the service-role client.
 *
 * Custom products belong to an advisor (RLS + clients are read with the
 * client's advisor), so a client on the old advisor's custom product would
 * silently fall back to the system preset after the move. We copy each
 * product used into the new advisor's library (reusing an identical one if
 * they already have it) and repoint the clients, so the numbers don't change.
 */
import { createAdminClient } from "@/lib/supabase/admin";

type Admin = ReturnType<typeof createAdminClient>;

const PRODUCT_COPY_OMIT = new Set(["id", "user_id", "created_at", "updated_at", "is_favorite"]);

async function copyProductTo(admin: Admin, productId: string, toUserId: string, fromLabel: string): Promise<string | null> {
  const { data: src } = await admin.from("custom_products").select("*").eq("id", productId).maybeSingle();
  if (!src) return null;

  // Identical product already in the target library? Reuse it.
  const { data: same } = await admin
    .from("custom_products")
    .select("id, config, engine_preset")
    .eq("user_id", toUserId)
    .eq("name", src.name);
  const match = (same ?? []).find(
    (p) => p.engine_preset === src.engine_preset && JSON.stringify(p.config) === JSON.stringify(src.config),
  );
  if (match) return match.id as string;

  const base: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) if (!PRODUCT_COPY_OMIT.has(k)) base[k] = v;

  // (user_id, name) is unique — suffix the name if it's taken.
  const names = [src.name, `${src.name} (from ${fromLabel})`];
  for (let n = 2; n <= 9; n++) names.push(`${src.name} (from ${fromLabel} ${n})`);
  for (const name of names) {
    const { data, error } = await admin
      .from("custom_products")
      .insert({ ...base, name, user_id: toUserId, is_favorite: false })
      .select("id")
      .single();
    if (!error && data) return data.id as string;
    if (error && error.code !== "23505") throw new Error(`copy product: ${error.message}`);
  }
  throw new Error("copy product: no free name");
}

export interface TransferResult {
  moved: number;
  renamed: { from: string; to: string }[];
  productsCopied: number;
}

/**
 * @param clientIds every client row to move (callers pass whole scenario
 *   groups: same advisor + same name).
 * @param onNameClash 'error' → throw if the target already has a client with
 *   one of these names; 'rename' → suffix the moved group's name instead.
 */
export async function transferClients(opts: {
  fromUserId: string;
  toUserId: string;
  clientIds: string[];
  fromLabel: string;
  onNameClash: "error" | "rename";
}): Promise<TransferResult> {
  const admin = createAdminClient();
  const result: TransferResult = { moved: 0, renamed: [], productsCopied: 0 };
  if (opts.clientIds.length === 0) return result;

  const { data: rows, error } = await admin
    .from("clients")
    .select("id, name, user_id, custom_product_id")
    .in("id", opts.clientIds)
    .eq("user_id", opts.fromUserId);
  if (error) throw new Error(error.message);
  const clients = rows ?? [];

  // Name clashes with the target's existing clients (would merge scenarios).
  const names = [...new Set(clients.map((c) => c.name as string))];
  const { data: targetSame } = await admin
    .from("clients")
    .select("name")
    .eq("user_id", opts.toUserId)
    .in("name", names);
  const taken = new Set((targetSame ?? []).map((c) => c.name as string));
  const rename = new Map<string, string>();
  for (const name of names) {
    if (!taken.has(name)) continue;
    if (opts.onNameClash === "error") {
      throw Object.assign(new Error(`That advisor already has a client named "${name}". Rename one of them first.`), { status: 409 });
    }
    let candidate = `${name} (from ${opts.fromLabel})`;
    for (let n = 2; taken.has(candidate); n++) candidate = `${name} (from ${opts.fromLabel} ${n})`;
    taken.add(candidate);
    rename.set(name, candidate);
    result.renamed.push({ from: name, to: candidate });
  }

  // Custom products → copies in the target library.
  const productMap = new Map<string, string | null>();
  for (const pid of new Set(clients.map((c) => c.custom_product_id as string | null).filter(Boolean) as string[])) {
    const copied = await copyProductTo(admin, pid, opts.toUserId, opts.fromLabel);
    productMap.set(pid, copied);
    if (copied) result.productsCopied += 1;
  }

  for (const c of clients) {
    const update: Record<string, unknown> = { user_id: opts.toUserId };
    if (rename.has(c.name)) update.name = rename.get(c.name);
    if (c.custom_product_id && productMap.get(c.custom_product_id)) update.custom_product_id = productMap.get(c.custom_product_id);
    const { error: e } = await admin.from("clients").update(update).eq("id", c.id);
    if (e) throw new Error(e.message);
    result.moved += 1;
  }
  // The projection cache is keyed by the client's advisor.
  const ids = clients.map((c) => c.id as string);
  await admin.from("projections").update({ user_id: opts.toUserId }).in("client_id", ids);
  return result;
}
