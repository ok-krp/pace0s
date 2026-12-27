-- Keep normalized workout deletions and the canonical cross-device snapshot atomic.
-- Flutter/native clients consume pace.sport.sessions from user_state; deleting only
-- sport_workout_sessions would otherwise leave a stale session in that snapshot.
CREATE OR REPLACE FUNCTION public.sport_delete_workout(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_deleted boolean := false;
  v_snapshot_changed boolean := false;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  IF p_id IS NULL THEN
    RAISE EXCEPTION 'Workout id is required'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.sport_workout_sessions
  WHERE id = p_id
    AND user_id = v_user_id;
  v_deleted := FOUND;

  -- Update the canonical snapshot in the same transaction. The existing
  -- user_state trigger publishes user_state_changed, so Flutter and any other
  -- native client receive the removal even if the initiating browser closes.
  -- Preserve the order and every unrelated session in the array.
  UPDATE public.user_state AS state
  SET value = COALESCE((
    SELECT pg_catalog.jsonb_agg(item.value ORDER BY item.ordinality)
    FROM pg_catalog.jsonb_array_elements(state.value)
      WITH ORDINALITY AS item(value, ordinality)
    WHERE item.value->>'id' IS DISTINCT FROM p_id::text
  ), '[]'::jsonb)
  WHERE state.user_id = v_user_id
    AND state.key = 'pace.sport.sessions'
    AND pg_catalog.jsonb_typeof(state.value) = 'array'
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(state.value) AS candidate(value)
      WHERE candidate.value->>'id' = p_id::text
    );
  v_snapshot_changed := FOUND;

  -- Also repair a stale snapshot idempotently if the normalized row was
  -- already removed by a previous partial/legacy path.
  RETURN v_deleted OR v_snapshot_changed;
END;
$function$;

COMMENT ON FUNCTION public.sport_delete_workout(uuid) IS
  'Deletes an owned normalized workout and removes its id from pace.sport.sessions atomically, publishing the canonical change to native clients.';
