\set ON_ERROR_STOP on

-- Disposable PostgreSQL contract test. The workflow runs this only against
-- its own postgres:17 service, never against a Supabase project.
CREATE SCHEMA IF NOT EXISTS auth;

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
  SELECT NULLIF(pg_catalog.current_setting('request.jwt.claim.sub', true), '')::uuid;
$function$;

CREATE TABLE IF NOT EXISTS public.sport_workout_sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);

CREATE TABLE public.user_state (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  key text NOT NULL,
  value jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  UNIQUE (user_id, key)
);

CREATE FUNCTION public.test_touch_user_state_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := pg_catalog.clock_timestamp();
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER test_user_state_touch
BEFORE UPDATE ON public.user_state
FOR EACH ROW EXECUTE FUNCTION public.test_touch_user_state_updated_at();

\ir ../supabase/migrations/20261217100000_propagate_sport_workout_deletions_to_user_state.sql

-- Exercise the RPC as the authenticated application role, with the same
-- owner-scoped RLS boundary expected on Supabase.
ALTER TABLE public.sport_workout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS test_sport_workout_owner ON public.sport_workout_sessions;
DROP POLICY IF EXISTS test_user_state_owner ON public.user_state;
CREATE POLICY test_sport_workout_owner
  ON public.sport_workout_sessions
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
CREATE POLICY test_user_state_owner
  ON public.user_state
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sport_delete_workout(uuid) TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sport_workout_sessions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_state TO authenticated;

SET ROLE authenticated;

DO $verify$
DECLARE
  v_user_a constant uuid := '00000000-0000-4000-8000-000000000101';
  v_user_b constant uuid := '00000000-0000-4000-8000-000000000102';
  v_deleted_a constant uuid := '00000000-0000-4000-8000-000000000201';
  v_keep_a constant uuid := '00000000-0000-4000-8000-000000000202';
  v_keep_a_2 constant uuid := '00000000-0000-4000-8000-000000000203';
  v_stale_a constant uuid := '00000000-0000-4000-8000-000000000204';
  v_session_b constant uuid := '00000000-0000-4000-8000-000000000205';
  v_before_updated_at timestamptz;
  v_after_updated_at timestamptz;
  v_value jsonb;
  v_result boolean;
BEGIN
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user_a::text, true);
  INSERT INTO public.sport_workout_sessions(id, user_id)
  VALUES
    (v_deleted_a, v_user_a),
    (v_keep_a, v_user_a),
    (v_keep_a_2, v_user_a);
  INSERT INTO public.user_state(user_id, key, value, updated_by, updated_at)
  VALUES (
    v_user_a,
    'pace.sport.sessions',
    pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('id', v_deleted_a, 'name', 'Delete this session'),
      pg_catalog.jsonb_build_object('id', v_keep_a, 'name', 'Keep first session'),
      pg_catalog.jsonb_build_object('id', v_keep_a_2, 'name', 'Keep second session')
    ),
    'device-a',
    '2026-01-01T00:00:00Z'
  );

  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user_b::text, true);
  INSERT INTO public.sport_workout_sessions(id, user_id)
  VALUES (v_session_b, v_user_b);
  INSERT INTO public.user_state(user_id, key, value, updated_by, updated_at)
  VALUES (
    v_user_b,
    'pace.sport.sessions',
    pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('id', v_session_b, 'name', 'Other account session')
    ),
    'device-b',
    '2026-01-01T00:00:00Z'
  );

  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user_a::text, true);
  SELECT updated_at INTO v_before_updated_at
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.sport.sessions';

  v_result := public.sport_delete_workout(v_deleted_a);
  IF v_result IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Owned workout deletion should return true';
  END IF;

  IF EXISTS (SELECT 1 FROM public.sport_workout_sessions WHERE id = v_deleted_a) THEN
    RAISE EXCEPTION 'The requested normalized workout was not deleted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sport_workout_sessions WHERE id = v_keep_a AND user_id = v_user_a)
     OR NOT EXISTS (SELECT 1 FROM public.sport_workout_sessions WHERE id = v_keep_a_2 AND user_id = v_user_a) THEN
    RAISE EXCEPTION 'Unrelated workouts of the owner must be preserved';
  END IF;

  SELECT value, updated_at INTO v_value, v_after_updated_at
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.sport.sessions';

  IF v_value IS DISTINCT FROM pg_catalog.jsonb_build_array(
    pg_catalog.jsonb_build_object('id', v_keep_a, 'name', 'Keep first session'),
    pg_catalog.jsonb_build_object('id', v_keep_a_2, 'name', 'Keep second session')
  ) THEN
    RAISE EXCEPTION 'Canonical snapshot did not remove only the deleted workout: %', v_value;
  END IF;
  IF v_after_updated_at <= v_before_updated_at THEN
    RAISE EXCEPTION 'The canonical snapshot timestamp must advance after deletion';
  END IF;

  -- A stale snapshot id is repaired even when its normalized row is already gone.
  UPDATE public.user_state
  SET value = value || pg_catalog.jsonb_build_array(
    pg_catalog.jsonb_build_object('id', v_stale_a, 'name', 'Stale snapshot only')
  )
  WHERE user_id = v_user_a AND key = 'pace.sport.sessions';

  v_result := public.sport_delete_workout(v_stale_a);
  IF v_result IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Stale snapshot repair should return true';
  END IF;

  SELECT value INTO v_value
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.sport.sessions';
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(v_value) AS item(value)
    WHERE item.value->>'id' = v_stale_a::text
  ) THEN
    RAISE EXCEPTION 'Stale workout id remains in the canonical snapshot: %', v_value;
  END IF;

  -- A different authenticated account cannot delete another user's session.
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user_b::text, true);
  v_result := public.sport_delete_workout(v_keep_a);
  IF v_result IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Cross-account deletion must return false';
  END IF;

  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user_a::text, true);
  IF NOT EXISTS (SELECT 1 FROM public.sport_workout_sessions WHERE id = v_keep_a AND user_id = v_user_a) THEN
    RAISE EXCEPTION 'Cross-account attempt deleted another user session';
  END IF;
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user_b::text, true);
  IF NOT EXISTS (SELECT 1 FROM public.sport_workout_sessions WHERE id = v_session_b AND user_id = v_user_b) THEN
    RAISE EXCEPTION 'Another account session was modified';
  END IF;

  v_result := public.sport_delete_workout('00000000-0000-4000-8000-000000000299');
  IF v_result IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Deleting a missing workout should return false';
  END IF;
END;
$verify$;

RESET ROLE;

SELECT 'sport delete workout cross-device snapshot test: PASS' AS result;
