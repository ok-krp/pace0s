-- Atomically clear one user's local-calendar Nutrition day.
-- Keep other dates untouched and clear both canonical rows and synchronized projections.
CREATE OR REPLACE FUNCTION public.clear_coach_ai_nutrition_day_v1(
  p_user_id uuid,
  p_log_date date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  day_key text;
  committed_at timestamptz := pg_catalog.clock_timestamp();
  deleted_count integer := 0;
  removed_ids jsonb := '[]'::jsonb;
  v_sync_cloud_allowed boolean := false;
BEGIN
  IF p_user_id IS NULL OR auth.uid() IS NULL OR auth.uid() <> p_user_id THEN
    RAISE EXCEPTION 'nutrition day owner mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(lc.opts @> '{"sync_cloud": true}'::jsonb, false)
    INTO v_sync_cloud_allowed
  FROM public.legal_consent AS lc
  WHERE lc.user_id = p_user_id
    AND lc.eula_version = '2026-07-10'
    AND lc.privacy_version = '2026-07-10'
  ORDER BY lc.consented_at DESC
  LIMIT 1;

  IF NOT COALESCE(v_sync_cloud_allowed, false) THEN
    RAISE EXCEPTION 'cloud sync consent required' USING ERRCODE = '42501';
  END IF;

  IF p_log_date IS NULL THEN
    RAISE EXCEPTION 'nutrition log date is required' USING ERRCODE = '22023';
  END IF;

  day_key := pg_catalog.to_char(p_log_date, 'YYYY-MM-DD');

  -- Serialize this operation with the per-key nutrition snapshot writers.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.nutrition.items', 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.nutrition.totals', 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.nutrition.deleted_ids', 0)
  );

  -- Persist IDs as remote tombstones so a device reconnecting with an old
  -- snapshot cannot re-create any item that belonged to this cleared day.
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ids.id)), '[]'::jsonb)
  INTO removed_ids
  FROM (
    SELECT food.id::text AS id
    FROM public.food_log AS food
    WHERE food.user_id = p_user_id
      AND food.log_date = p_log_date
    UNION
    SELECT entry.value ->> 'id' AS id
    FROM public.user_state AS snapshot
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
      CASE
        WHEN pg_catalog.jsonb_typeof(snapshot.value -> day_key) = 'array'
          THEN snapshot.value -> day_key
        ELSE '[]'::jsonb
      END
    ) AS entry(value)
    WHERE snapshot.user_id = p_user_id
      AND snapshot.key = 'pace.nutrition.items'
  ) AS ids
  WHERE ids.id IS NOT NULL
    AND pg_catalog.btrim(ids.id) <> '';

  DELETE FROM public.food_log
  WHERE user_id = p_user_id
    AND log_date = p_log_date;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;

  INSERT INTO public.user_state AS current_state (user_id, key, value, updated_at, updated_by)
  VALUES (p_user_id, 'pace.nutrition.items', '{}'::jsonb, committed_at, 'coach_ai')
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = CASE
      WHEN pg_catalog.jsonb_typeof(current_state.value) = 'object'
        THEN current_state.value - day_key
      ELSE '{}'::jsonb
    END,
    updated_at = GREATEST(committed_at, current_state.updated_at + interval '1 microsecond'),
    updated_by = 'coach_ai';

  INSERT INTO public.user_state AS current_state (user_id, key, value, updated_at, updated_by)
  VALUES (
    p_user_id,
    'pace.nutrition.deleted_ids',
    pg_catalog.jsonb_build_object(day_key, removed_ids),
    committed_at,
    'coach_ai'
  )
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = pg_catalog.jsonb_set(
      CASE
        WHEN pg_catalog.jsonb_typeof(current_state.value) = 'object'
          THEN current_state.value
        ELSE '{}'::jsonb
      END,
      ARRAY[day_key],
      (
        CASE
          WHEN pg_catalog.jsonb_typeof(current_state.value -> day_key) = 'array'
            THEN current_state.value -> day_key
          ELSE '[]'::jsonb
        END
      ) || excluded.value -> day_key,
      true
    ),
    updated_at = GREATEST(committed_at, current_state.updated_at + interval '1 microsecond'),
    updated_by = 'coach_ai';

  INSERT INTO public.user_state AS current_state (user_id, key, value, updated_at, updated_by)
  VALUES (p_user_id, 'pace.nutrition.totals', '{}'::jsonb, committed_at, 'coach_ai')
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = CASE
      WHEN pg_catalog.jsonb_typeof(current_state.value) = 'object'
        THEN current_state.value - day_key
      ELSE '{}'::jsonb
    END,
    updated_at = GREATEST(committed_at, current_state.updated_at + interval '1 microsecond'),
    updated_by = 'coach_ai';

  RETURN pg_catalog.jsonb_build_object(
    'log_date', day_key,
    'deleted_count', deleted_count,
    'tombstoned_count', pg_catalog.jsonb_array_length(removed_ids),
    'state_cleared', true
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.clear_coach_ai_nutrition_day_v1(uuid, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.clear_coach_ai_nutrition_day_v1(uuid, date)
  TO authenticated;

COMMENT ON FUNCTION public.clear_coach_ai_nutrition_day_v1(uuid, date) IS
  'Atomically removes one account-owned Nutrition day from food_log and both synchronized user_state projections. Other dates are preserved.';
