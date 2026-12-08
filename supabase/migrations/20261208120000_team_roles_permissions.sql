-- Workspace roles & permissions (Dec 2026).
--
-- Owner (the account holder) sees, edits and deletes every client in the
-- workspace. Admins and Users always control their OWN clients; teammates'
-- clients are reachable only through per-member permissions:
--   view_all_clients / edit_all_clients / delete_all_clients
-- stored as overrides in team_members.permissions (NULL / missing key = the
-- role default: Admin on, User off).
--
-- BEHAVIOUR CHANGE: team members used to see the Owner's clients and the
-- Owner could NOT see members' clients. Now a User sees only their own; the
-- Owner sees everyone's. Existing Admins keep the Admin role, whose defaults
-- give them every teammate's clients.
--
-- MIRRORED IN TS: lib/auth/team-access.ts (getWorkspaceContext /
-- accessibleUserIds). Change both together.

ALTER TABLE team_members ADD COLUMN IF NOT EXISTS permissions jsonb;

CREATE INDEX IF NOT EXISTS idx_team_members_member_active
  ON team_members (member_user_id) WHERE status = 'active';

-- Can the caller act on data owned by `target` (a user id)? `action` is
-- 'view' | 'edit' | 'delete'. SECURITY DEFINER so it can read team_members
-- regardless of that table's RLS (members can't list teammates).
CREATE OR REPLACE FUNCTION public.team_can_access(target uuid, action text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  viewer uuid := auth.uid();
  m record;
  perm_key text;
BEGIN
  IF viewer IS NULL OR target IS NULL THEN
    RETURN false;
  END IF;
  IF target = viewer THEN
    RETURN true;
  END IF;

  -- Is the caller an active member of someone's workspace?
  SELECT tm.team_owner_id, tm.role, tm.permissions
    INTO m
    FROM profiles p
    JOIN team_members tm
      ON tm.team_owner_id = p.team_owner_id
     AND tm.member_user_id = viewer
     AND tm.status = 'active'
   WHERE p.id = viewer
   LIMIT 1;

  IF NOT FOUND THEN
    -- Owner (or solo account): full access to their active members' data.
    RETURN EXISTS (
      SELECT 1 FROM team_members
       WHERE team_owner_id = viewer
         AND member_user_id = target
         AND status = 'active'
    );
  END IF;

  -- Member: target must be in the same workspace…
  IF NOT (
    target = m.team_owner_id
    OR EXISTS (
      SELECT 1 FROM team_members
       WHERE team_owner_id = m.team_owner_id
         AND member_user_id = target
         AND status = 'active'
    )
  ) THEN
    RETURN false;
  END IF;

  -- …and every teammate action needs "see all team clients".
  IF NOT COALESCE((m.permissions ->> 'view_all_clients')::boolean, m.role = 'admin') THEN
    RETURN false;
  END IF;
  IF action = 'view' THEN
    RETURN true;
  END IF;

  perm_key := CASE action
    WHEN 'edit' THEN 'edit_all_clients'
    WHEN 'delete' THEN 'delete_all_clients'
    ELSE NULL
  END;
  IF perm_key IS NULL THEN
    RETURN false;
  END IF;
  RETURN COALESCE((m.permissions ->> perm_key)::boolean, m.role = 'admin');
END;
$$;

REVOKE ALL ON FUNCTION public.team_can_access(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_can_access(uuid, text) TO authenticated;

-- Drop every existing policy on these tables that encodes the OLD team rule
-- ("members see the owner's rows"), whatever it is named in this database,
-- so no stale permissive policy survives alongside the new ones.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT policyname, tablename FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename IN ('clients', 'projections', 'report_history')
       AND (COALESCE(qual, '') || COALESCE(with_check, '')) ILIKE '%team_owner_id%'
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;
END $$;

-- clients ------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view own clients" ON clients;
CREATE POLICY "Users can view own clients" ON clients
  FOR SELECT USING (
    user_id = (SELECT auth.uid())
    OR public.team_can_access(user_id, 'view')
  );

DROP POLICY IF EXISTS "Users can update own clients" ON clients;
CREATE POLICY "Users can update own clients" ON clients
  FOR UPDATE USING (
    user_id = (SELECT auth.uid())
    OR public.team_can_access(user_id, 'edit')
  );

DROP POLICY IF EXISTS "Users can delete own clients" ON clients;
CREATE POLICY "Users can delete own clients" ON clients
  FOR DELETE USING (
    user_id = (SELECT auth.uid())
    OR public.team_can_access(user_id, 'delete')
  );

-- projections (a cache: anyone who can see the client may read/refresh it) --
DROP POLICY IF EXISTS "Users can view own projections" ON projections;
CREATE POLICY "Users can view own projections" ON projections
  FOR SELECT USING (
    user_id = (SELECT auth.uid())
    OR public.team_can_access(user_id, 'view')
  );

DROP POLICY IF EXISTS "Users can create own projections" ON projections;
CREATE POLICY "Users can create own projections" ON projections
  FOR INSERT WITH CHECK (
    user_id = (SELECT auth.uid())
    OR public.team_can_access(user_id, 'view')
  );

DROP POLICY IF EXISTS "Users can delete own projections" ON projections;
CREATE POLICY "Users can delete own projections" ON projections
  FOR DELETE USING (
    user_id = (SELECT auth.uid())
    OR public.team_can_access(user_id, 'view')
  );

-- report_history: teammates' reports are visible to those who can see them.
DROP POLICY IF EXISTS "Users can view their own report history" ON report_history;
CREATE POLICY "Users can view their own report history" ON report_history
  FOR SELECT USING (
    user_id = (SELECT auth.uid())
    OR public.team_can_access(user_id, 'view')
  );

-- One-time grandfathering: Users who could see their Owner's clients under the
-- old rule keep working on them. Active non-Admin members of a team whose
-- Owner has clients get "see" + "edit" team clients (the Owner can switch it
-- off). Members invited from now on start from the plain User defaults.
UPDATE team_members tm
   SET permissions = '{"view_all_clients": true, "edit_all_clients": true}'::jsonb
 WHERE tm.status = 'active'
   AND tm.role <> 'admin'
   AND tm.permissions IS NULL
   AND tm.member_user_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM clients c WHERE c.user_id = tm.team_owner_id);
