-- A deleted program is detached from normalized workouts by FK ON DELETE SET NULL.
-- Remove the same reference from the canonical snapshots consumed by native clients.
CREATE OR REPLACE FUNCTION public.sport_delete_program(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_deleted boolean := false;
  v_program_snapshot_changed boolean := false;
  v_sessions_snapshot_changed boolean := false;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  IF p_id IS NULL THEN
    RAISE EXCEPTION 'Program id is required'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.sport_programs
  WHERE id = p_id
    AND user_id = v_user_id;
  v_deleted := FOUND;

  -- Remove the canonical program entry. Program items are deleted by the
  -- existing FK cascade; this makes the native program snapshot agree.
  UPDATE public.user_state AS state
  SET value = COALESCE((
    SELECT pg_catalog.jsonb_agg(item.value ORDER BY item.ordinality)
    FROM pg_catalog.jsonb_array_elements(state.value)
      WITH ORDINALITY AS item(value, ordinality)
    WHERE item.value->>'id' IS DISTINCT FROM p_id::text
  ), '[]'::jsonb)
  WHERE state.user_id = v_user_id
    AND state.key = 'pace.sport.programs'
    AND pg_catalog.jsonb_typeof(state.value) = 'array'
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(state.value) AS candidate(value)
      WHERE candidate.value->>'id' = p_id::text
    );
  v_program_snapshot_changed := FOUND;

  -- The normalized FK sets program_id to NULL on historical workouts.
  -- Mirror that same detach in the canonical snapshot used by Flutter/native.
  UPDATE public.user_state AS state
  SET value = COALESCE((
    SELECT pg_catalog.jsonb_agg(
      CASE
        WHEN item.value->>'programId' = p_id::text
          THEN item.value - 'programId'
        ELSE item.value
      END
      ORDER BY item.ordinality
    )
    FROM pg_catalog.jsonb_array_elements(state.value)
      WITH ORDINALITY AS item(value, ordinality)
  ), '[]'::jsonb)
  WHERE state.user_id = v_user_id
    AND state.key = 'pace.sport.sessions'
    AND pg_catalog.jsonb_typeof(state.value) = 'array'
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(state.value) AS candidate(value)
      WHERE candidate.value->>'programId' = p_id::text
    );
  v_sessions_snapshot_changed := FOUND;

  RETURN v_deleted OR v_program_snapshot_changed OR v_sessions_snapshot_changed;
END;
$function$;

COMMENT ON FUNCTION public.sport_delete_program(uuid) IS
  'Deletes an owned Sport program and atomically removes its canonical program entry and historical workout references from user_state.';
