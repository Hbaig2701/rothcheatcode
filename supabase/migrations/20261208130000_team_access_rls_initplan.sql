-- Team RLS performance (follow-up to 20261208120000_team_roles_permissions).
--
-- The first version called team_can_access(user_id, …) once PER ROW that
-- isn't the caller's own. The clients list pages through every projection row
-- of every visible advisor (append-only history, ~20 rows per client), so an
-- Owner or Admin paid a plpgsql call with two lookups for each teammate row.
--
-- team_accessible_user_ids(action) returns the whole set of advisor ids the
-- caller may act on, and the policies wrap it in (SELECT …) so Postgres
-- evaluates it ONCE per statement (an InitPlan), per Supabase RLS guidance.
-- Semantics are identical to team_can_access(); that function stays for
-- ad-hoc checks.

CREATE OR REPLACE FUNCTION public.team_accessible_user_ids(action text)
RETURNS uuid[]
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
  IF viewer IS NULL THEN
    RETURN ARRAY[]::uuid[];
  END IF;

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
    -- Owner (or solo account): every active member.
    RETURN COALESCE(ARRAY(
      SELECT member_user_id FROM team_members
       WHERE team_owner_id = viewer
         AND status = 'active'
         AND member_user_id IS NOT NULL
    ), ARRAY[]::uuid[]);
  END IF;

  IF NOT COALESCE((m.permissions ->> 'view_all_clients')::boolean, m.role = 'admin') THEN
    RETURN ARRAY[]::uuid[];
  END IF;
  IF action <> 'view' THEN
    perm_key := CASE action
      WHEN 'edit' THEN 'edit_all_clients'
      WHEN 'delete' THEN 'delete_all_clients'
      ELSE NULL
    END;
    IF perm_key IS NULL OR NOT COALESCE((m.permissions ->> perm_key)::boolean, m.role = 'admin') THEN
      RETURN ARRAY[]::uuid[];
    END IF;
  END IF;

  RETURN ARRAY(
    SELECT m.team_owner_id
    UNION
    SELECT member_user_id FROM team_members
     WHERE team_owner_id = m.team_owner_id
       AND status = 'active'
       AND member_user_id IS NOT NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.team_accessible_user_ids(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_accessible_user_ids(text) TO authenticated;

-- clients
DROP POLICY IF EXISTS "Users can view own clients" ON clients;
CREATE POLICY "Users can view own clients" ON clients
  FOR SELECT USING (
    user_id = (SELECT auth.uid())
    OR user_id = ANY ((SELECT public.team_accessible_user_ids('view'))::uuid[])
  );

DROP POLICY IF EXISTS "Users can update own clients" ON clients;
CREATE POLICY "Users can update own clients" ON clients
  FOR UPDATE USING (
    user_id = (SELECT auth.uid())
    OR user_id = ANY ((SELECT public.team_accessible_user_ids('edit'))::uuid[])
  );

DROP POLICY IF EXISTS "Users can delete own clients" ON clients;
CREATE POLICY "Users can delete own clients" ON clients
  FOR DELETE USING (
    user_id = (SELECT auth.uid())
    OR user_id = ANY ((SELECT public.team_accessible_user_ids('delete'))::uuid[])
  );

-- projections
DROP POLICY IF EXISTS "Users can view own projections" ON projections;
CREATE POLICY "Users can view own projections" ON projections
  FOR SELECT USING (
    user_id = (SELECT auth.uid())
    OR user_id = ANY ((SELECT public.team_accessible_user_ids('view'))::uuid[])
  );

DROP POLICY IF EXISTS "Users can create own projections" ON projections;
CREATE POLICY "Users can create own projections" ON projections
  FOR INSERT WITH CHECK (
    user_id = (SELECT auth.uid())
    OR user_id = ANY ((SELECT public.team_accessible_user_ids('view'))::uuid[])
  );

DROP POLICY IF EXISTS "Users can delete own projections" ON projections;
CREATE POLICY "Users can delete own projections" ON projections
  FOR DELETE USING (
    user_id = (SELECT auth.uid())
    OR user_id = ANY ((SELECT public.team_accessible_user_ids('view'))::uuid[])
  );

-- report_history
DROP POLICY IF EXISTS "Users can view their own report history" ON report_history;
CREATE POLICY "Users can view their own report history" ON report_history
  FOR SELECT USING (
    user_id = (SELECT auth.uid())
    OR user_id = ANY ((SELECT public.team_accessible_user_ids('view'))::uuid[])
  );
