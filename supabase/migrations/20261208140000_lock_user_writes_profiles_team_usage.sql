-- SECURITY: stop signed-in users writing profiles / team_members / usage
-- directly through PostgREST (Dec 8 2026).
--
-- Verified on prod with throwaway accounts before this migration, a normal
-- logged-in user, using only the public anon key + their own session, could:
--   1. UPDATE their own profiles row: role = 'admin' (platform admin, incl.
--      admin pages / login-as), plan / subscription_status (free paid plan),
--      team_owner_id.
--   2. INSERT into team_members {team_owner_id: self, member_user_id: anyone,
--      status: 'active'} via the old "Owners can manage team" FOR ALL policy —
--      and the Owner branch of team_accessible_user_ids() then handed them that
--      person's clients, projections and reports.
--   3. UPDATE their own usage counters (quota bypass).
--
-- Every legitimate write to these three tables goes through the service role
-- (createAdminClient) in API routes and the Stripe webhook, which bypasses
-- both RLS and these grants. Reads are unchanged (SELECT policies stay).

-- team_members: owners may READ their team; all writes go via the API.
DROP POLICY IF EXISTS "Owners can manage team" ON public.team_members;
CREATE POLICY "Owners can view team" ON public.team_members
  FOR SELECT USING (auth.uid() = team_owner_id);

REVOKE INSERT, UPDATE, DELETE ON public.team_members FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.profiles     FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.usage        FROM anon, authenticated;

-- Clean up anything forged through the old policy: an active membership
-- whose invite was never accepted (accepted_at NULL) was not created by the
-- accept flow. Mark removed rather than delete so it stays auditable.
UPDATE public.team_members
   SET status = 'removed'
 WHERE status = 'active'
   AND accepted_at IS NULL
   AND member_user_id IS NOT NULL;

-- Anyone who self-promoted to admin: review with
--   SELECT id, email, role, updated_at FROM profiles WHERE role = 'admin';
