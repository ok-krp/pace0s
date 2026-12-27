-- Atomically clear one user's local-calendar Nutrition day.
-- Serialize snapshot writes and reject stale replays of IDs already tombstoned.
CREATE OR REPLACE FUNCTION public.guard_deleted_nutrition_food_log_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_deleted_ids jsonb;
  v_all_ids jsonb;
BEGIN
  -- This is the same transaction lock used by clear_coach_ai_nutrition_day_v1.
  -- If an insert wins first, the clear waits and deletes it; if the clear wins,
  -- this insert waits and then observes the committed tombstone.
  IF NOT pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended(NEW.user_id::text || ':pace.nutrition.deleted_ids', 0)
  ) THEN
    RAISE EXCEPTION 'concurrent Nutrition mutation; retry after day deletion lock is released'
      USING ERRCODE = '40001';
  END IF;

  SELECT value INTO v_deleted_ids
  FROM public.user_state
  WHERE user_id = NEW.user_id
    AND key = 'pace.nutrition.deleted_ids';

  SELECT COALESCE(pg_catalog.jsonb_agg(entry.id), '[]'::jsonb)
  INTO v_all_ids
  FROM pg_catalog.jsonb_each(
    CASE
      WHEN pg_catalog.jsonb_typeof(v_deleted_ids) = 'object' THEN v_deleted_ids
      ELSE '{}'::jsonb
    END
  ) AS day_entry(day_key, ids)
  CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
    CASE
      WHEN pg_catalog.jsonb_typeof(day_entry.ids) = 'array' THEN day_entry.ids
      ELSE '[]'::jsonb
    END
  ) AS entry(id);

  IF v_all_ids ? NEW.id::text THEN
    RAISE EXCEPTION 'nutrition item % was already deleted', NEW.id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_deleted_nutrition_food_log_v1()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS guard_deleted_nutrition_food_log_v1 ON public.food_log;
CREATE TRIGGER guard_deleted_nutrition_food_log_v1
  BEFORE INSERT OR UPDATE ON public.food_log
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_deleted_nutrition_food_log_v1();

COMMENT ON FUNCTION public.guard_deleted_nutrition_food_log_v1() IS
  'Rejects food_log inserts and updates that would resurrect an ID already present in the account Nutrition tombstones.';

CREATE OR REPLACE FUNCTION public.filter_deleted_nutrition_snapshot_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_deleted_ids jsonb;
  v_existing_ids jsonb;
  v_current_updated_at timestamptz;
  v_all_ids jsonb;
  v_snapshot jsonb;
  v_filtered jsonb := '{}'::jsonb;
  v_filtered_day jsonb;
  v_existing_day jsonb;
  v_incoming_day jsonb;
  v_merged_day jsonb;
  v_day record;
  v_wrapped boolean := false;
BEGIN
  -- Tombstone writes are merged under the same lock used by day deletion.
  -- This prevents concurrent single-item deletes from overwriting one another.
  IF NEW.key = 'pace.nutrition.deleted_ids' THEN
    IF NOT pg_catalog.pg_try_advisory_xact_lock(
      pg_catalog.hashtextextended(NEW.user_id::text || ':pace.nutrition.deleted_ids', 0)
    ) THEN
      RAISE EXCEPTION 'concurrent Nutrition mutation; retry after day deletion lock is released'
        USING ERRCODE = '40001';
    END IF;

    SELECT value, updated_at
      INTO v_existing_ids, v_current_updated_at
    FROM public.user_state
    WHERE user_id = NEW.user_id
      AND key = 'pace.nutrition.deleted_ids';

    IF v_current_updated_at IS NOT NULL THEN
      NEW.updated_at := GREATEST(NEW.updated_at, v_current_updated_at + interval '1 microsecond');
    END IF;

    v_filtered := CASE
      WHEN pg_catalog.jsonb_typeof(v_existing_ids) = 'object' THEN v_existing_ids
      ELSE '{}'::jsonb
    END;

    IF NEW.value IS NULL OR pg_catalog.jsonb_typeof(NEW.value) <> 'object' THEN
      NEW.value := v_filtered;
      RETURN NEW;
    END IF;

    FOR v_day IN SELECT key, value FROM pg_catalog.jsonb_each(NEW.value)
    LOOP
      v_existing_day := CASE
        WHEN pg_catalog.jsonb_typeof(v_filtered -> v_day.key) = 'array'
          THEN v_filtered -> v_day.key
        ELSE '[]'::jsonb
      END;
      v_incoming_day := CASE
        WHEN pg_catalog.jsonb_typeof(v_day.value) = 'array'
          THEN v_day.value
        ELSE '[]'::jsonb
      END;

      SELECT COALESCE(pg_catalog.jsonb_agg(merged.id), '[]'::jsonb)
      INTO v_merged_day
      FROM (
        SELECT DISTINCT entry.value AS id
        FROM pg_catalog.jsonb_array_elements(v_existing_day || v_incoming_day) AS entry(value)
        ORDER BY entry.value
      ) AS merged;

      v_filtered := pg_catalog.jsonb_set(v_filtered, ARRAY[v_day.key], v_merged_day, true);
    END LOOP;

    NEW.value := v_filtered;
    RETURN NEW;
  END IF;

  IF NEW.key NOT IN (
    'pace.nutrition.items',
    'pace.domain.nutrition.items',
    'lt.nutrition.items',
    'lt.domain.nutrition.items'
  ) THEN
    RETURN NEW;
  END IF;

  -- Coordinate with day deletion and the food_log guard. A stale snapshot
  -- written after a clear is filtered against the committed tombstones.
  IF NOT pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended(NEW.user_id::text || ':pace.nutrition.deleted_ids', 0)
  ) THEN
    RAISE EXCEPTION 'concurrent Nutrition mutation; retry after day deletion lock is released'
      USING ERRCODE = '40001';
  END IF;

  SELECT updated_at INTO v_current_updated_at
  FROM public.user_state
  WHERE user_id = NEW.user_id
    AND key = NEW.key;

  IF v_current_updated_at IS NOT NULL THEN
    NEW.updated_at := GREATEST(NEW.updated_at, v_current_updated_at + interval '1 microsecond');
  END IF;

  SELECT value INTO v_deleted_ids
  FROM public.user_state
  WHERE user_id = NEW.user_id
    AND key = 'pace.nutrition.deleted_ids';

  IF v_deleted_ids IS NULL OR pg_catalog.jsonb_typeof(v_deleted_ids) <> 'object' THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(entry.id), '[]'::jsonb)
  INTO v_all_ids
  FROM pg_catalog.jsonb_each(v_deleted_ids) AS day_entry(day_key, ids)
  CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
    CASE
      WHEN pg_catalog.jsonb_typeof(day_entry.ids) = 'array' THEN day_entry.ids
      ELSE '[]'::jsonb
    END
  ) AS entry(id);

  v_wrapped :=
    pg_catalog.jsonb_typeof(NEW.value) = 'object'
    AND NEW.value ? 'value'
    AND pg_catalog.jsonb_typeof(NEW.value -> 'value') = 'object';
  v_snapshot := CASE WHEN v_wrapped THEN NEW.value -> 'value' ELSE NEW.value END;
  IF pg_catalog.jsonb_typeof(v_snapshot) <> 'object' THEN
    RETURN NEW;
  END IF;

  FOR v_day IN SELECT key, value FROM pg_catalog.jsonb_each(v_snapshot)
  LOOP
    IF pg_catalog.jsonb_typeof(v_day.value) = 'array' THEN
      SELECT COALESCE(pg_catalog.jsonb_agg(entry.value), '[]'::jsonb)
      INTO v_filtered_day
      FROM pg_catalog.jsonb_array_elements(v_day.value) AS entry(value)
      WHERE entry.value ->> 'id' IS NULL
         OR NOT (v_all_ids ? (entry.value ->> 'id'));
      v_filtered := pg_catalog.jsonb_set(v_filtered, ARRAY[v_day.key], v_filtered_day, true);
    ELSE
      v_filtered := pg_catalog.jsonb_set(v_filtered, ARRAY[v_day.key], v_day.value, true);
    END IF;
  END LOOP;

  IF v_wrapped THEN
    NEW.value := pg_catalog.jsonb_set(
      pg_catalog.jsonb_set(
        pg_catalog.jsonb_set(
          NEW.value,
          '{value}',
          v_filtered,
          true
        ),
        '{updatedAt}',
        pg_catalog.to_jsonb(pg_catalog.clock_timestamp()::text),
        true
      ),
      '{mutationId}',
      pg_catalog.to_jsonb(pg_catalog.gen_random_uuid()::text),
      true
    );
  ELSE
    NEW.value := v_filtered;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.filter_deleted_nutrition_snapshot_v1()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS filter_deleted_nutrition_snapshot_v1 ON public.user_state;
CREATE TRIGGER filter_deleted_nutrition_snapshot_v1
  BEFORE INSERT OR UPDATE ON public.user_state
  FOR EACH ROW
  EXECUTE FUNCTION public.filter_deleted_nutrition_snapshot_v1();

COMMENT ON FUNCTION public.filter_deleted_nutrition_snapshot_v1() IS
  'Merges account-scoped deletion tombstones and filters tombstoned food IDs from canonical and legacy Nutrition snapshots.';

CREATE OR REPLACE FUNCTION public.delete_coach_ai_nutrition_items_v1(
  p_user_id uuid,
  p_food_log_ids uuid[],
  p_fallback_date date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  committed_at timestamptz := pg_catalog.clock_timestamp();
  v_sync_cloud_allowed boolean := false;
  v_tombstones jsonb := '{}'::jsonb;
  v_deleted_count integer := 0;
  v_tombstoned_count integer := 0;
BEGIN
  IF p_user_id IS NULL OR auth.uid() IS NULL OR auth.uid() <> p_user_id THEN
    RAISE EXCEPTION 'nutrition item owner mismatch' USING ERRCODE = '42501';
  END IF;

  IF p_fallback_date IS NULL THEN
    RAISE EXCEPTION 'nutrition fallback date is required' USING ERRCODE = '22023';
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

  SELECT pg_catalog.count(DISTINCT requested.id)
    INTO v_tombstoned_count
  FROM pg_catalog.unnest(p_food_log_ids) AS requested(id)
  WHERE requested.id IS NOT NULL;

  IF v_tombstoned_count = 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'deleted_count', 0,
      'tombstoned_count', 0,
      'state_cleared', true
    );
  END IF;

  -- Serialize the tombstone publication and delete with day clears, snapshot
  -- pushes, and the food_log resurrection guard.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.nutrition.deleted_ids', 0)
  );

  SELECT COALESCE(pg_catalog.jsonb_object_agg(grouped.day_key, grouped.ids), '{}'::jsonb)
    INTO v_tombstones
  FROM (
    SELECT
      pg_catalog.to_char(COALESCE(food.log_date, p_fallback_date), 'YYYY-MM-DD') AS day_key,
      pg_catalog.jsonb_agg(DISTINCT requested.id::text) AS ids
    FROM (
      SELECT DISTINCT id
      FROM pg_catalog.unnest(p_food_log_ids) AS input(id)
      WHERE id IS NOT NULL
    ) AS requested
    LEFT JOIN public.food_log AS food
      ON food.user_id = p_user_id
     AND food.id = requested.id
    GROUP BY COALESCE(food.log_date, p_fallback_date)
  ) AS grouped;

  -- The BEFORE INSERT trigger merges these IDs with every existing date
  -- without losing concurrent single-item or whole-day tombstones.
  INSERT INTO public.user_state AS current_state (user_id, key, value, updated_at, updated_by)
  VALUES (p_user_id, 'pace.nutrition.deleted_ids', v_tombstones, committed_at, 'nutrition_delete')
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = GREATEST(committed_at, current_state.updated_at + interval '1 microsecond'),
        updated_by = 'nutrition_delete';

  -- Tombstones are committed in the same transaction before any stale writer
  -- can proceed past the shared advisory lock.
  DELETE FROM public.food_log
  WHERE user_id = p_user_id
    AND id = ANY(p_food_log_ids);
  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object(
    'deleted_count', v_deleted_count,
    'tombstoned_count', v_tombstoned_count,
    'state_cleared', true
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_coach_ai_nutrition_items_v1(uuid, uuid[], date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_coach_ai_nutrition_items_v1(uuid, uuid[], date)
  TO authenticated;

COMMENT ON FUNCTION public.delete_coach_ai_nutrition_items_v1(uuid, uuid[], date) IS
  'Atomically tombstones and deletes account-owned Nutrition rows so delayed devices cannot resurrect them.';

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

  -- The snapshot and tombstone triggers use the same deleted_ids lock.
  -- This serializes stale user_state and food_log writes with this clear.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.nutrition.items', 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.domain.nutrition.items', 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.nutrition.totals', 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.domain.nutrition.totals', 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':pace.nutrition.deleted_ids', 0)
  );

  -- Include canonical food_log rows and IDs that exist only in current/legacy
  -- raw or domain-envelope snapshots. UNION keeps the tombstone set unique.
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
        WHEN snapshot.key IN ('pace.domain.nutrition.items', 'lt.domain.nutrition.items')
          AND pg_catalog.jsonb_typeof(snapshot.value -> 'value') = 'object'
          AND pg_catalog.jsonb_typeof(snapshot.value -> 'value' -> day_key) = 'array'
          THEN snapshot.value -> 'value' -> day_key
        WHEN snapshot.key IN ('pace.nutrition.items', 'lt.nutrition.items')
          AND pg_catalog.jsonb_typeof(snapshot.value) = 'object'
          AND pg_catalog.jsonb_typeof(snapshot.value -> day_key) = 'array'
          THEN snapshot.value -> day_key
        ELSE '[]'::jsonb
      END
    ) AS entry(value)
    WHERE snapshot.user_id = p_user_id
      AND snapshot.key IN (
        'pace.nutrition.items',
        'pace.domain.nutrition.items',
        'lt.nutrition.items',
        'lt.domain.nutrition.items'
      )
  ) AS ids
  WHERE ids.id IS NOT NULL
    AND pg_catalog.btrim(ids.id) <> '';

  DELETE FROM public.food_log
  WHERE user_id = p_user_id
    AND log_date = p_log_date;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;

  -- Clear the raw compatibility projections.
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
  VALUES (p_user_id, 'pace.nutrition.totals', '{}'::jsonb, committed_at, 'coach_ai')
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = CASE
      WHEN pg_catalog.jsonb_typeof(current_state.value) = 'object'
        THEN current_state.value - day_key
      ELSE '{}'::jsonb
    END,
    updated_at = GREATEST(committed_at, current_state.updated_at + interval '1 microsecond'),
    updated_by = 'coach_ai';

  -- Clear the current domain envelopes too. These are the records read by
  -- useDomainState; clearing only the raw compatibility keys is insufficient.
  INSERT INTO public.user_state AS current_state (user_id, key, value, updated_at, updated_by)
  VALUES (
    p_user_id,
    'pace.domain.nutrition.items',
    pg_catalog.jsonb_build_object(
      'version', 1,
      'updatedAt', committed_at::text,
      'mutationId', pg_catalog.gen_random_uuid()::text,
      'value', '{}'::jsonb
    ),
    committed_at,
    'coach_ai'
  )
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = pg_catalog.jsonb_build_object(
      'version', 1,
      'updatedAt', GREATEST(committed_at, current_state.updated_at + interval '1 microsecond')::text,
      'mutationId', pg_catalog.gen_random_uuid()::text,
      'value', CASE
        WHEN pg_catalog.jsonb_typeof(current_state.value -> 'value') = 'object'
          THEN (current_state.value -> 'value') - day_key
        WHEN pg_catalog.jsonb_typeof(current_state.value) = 'object'
          THEN current_state.value - day_key
        ELSE '{}'::jsonb
      END
    ),
    updated_at = GREATEST(committed_at, current_state.updated_at + interval '1 microsecond'),
    updated_by = 'coach_ai';

  INSERT INTO public.user_state AS current_state (user_id, key, value, updated_at, updated_by)
  VALUES (
    p_user_id,
    'pace.domain.nutrition.totals',
    pg_catalog.jsonb_build_object(
      'version', 1,
      'updatedAt', committed_at::text,
      'mutationId', pg_catalog.gen_random_uuid()::text,
      'value', '{}'::jsonb
    ),
    committed_at,
    'coach_ai'
  )
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = pg_catalog.jsonb_build_object(
      'version', 1,
      'updatedAt', GREATEST(committed_at, current_state.updated_at + interval '1 microsecond')::text,
      'mutationId', pg_catalog.gen_random_uuid()::text,
      'value', CASE
        WHEN pg_catalog.jsonb_typeof(current_state.value -> 'value') = 'object'
          THEN (current_state.value -> 'value') - day_key
        WHEN pg_catalog.jsonb_typeof(current_state.value) = 'object'
          THEN current_state.value - day_key
        ELSE '{}'::jsonb
      END
    ),
    updated_at = GREATEST(committed_at, current_state.updated_at + interval '1 microsecond'),
    updated_by = 'coach_ai';

  -- Remove the same date from any legacy aliases that still exist.
  UPDATE public.user_state AS current_state
  SET value = CASE
        WHEN current_state.key IN ('lt.domain.nutrition.items', 'lt.domain.nutrition.totals') THEN
          pg_catalog.jsonb_build_object(
            'version', 1,
            'updatedAt', GREATEST(committed_at, current_state.updated_at + interval '1 microsecond')::text,
            'mutationId', pg_catalog.gen_random_uuid()::text,
            'value', CASE
              WHEN pg_catalog.jsonb_typeof(current_state.value -> 'value') = 'object'
                THEN (current_state.value -> 'value') - day_key
              WHEN pg_catalog.jsonb_typeof(current_state.value) = 'object'
                THEN current_state.value - day_key
              ELSE '{}'::jsonb
            END
          )
        WHEN pg_catalog.jsonb_typeof(current_state.value) = 'object'
          THEN current_state.value - day_key
        ELSE '{}'::jsonb
      END,
      updated_at = GREATEST(committed_at, current_state.updated_at + interval '1 microsecond'),
      updated_by = 'coach_ai'
  WHERE current_state.user_id = p_user_id
    AND current_state.key IN (
      'lt.nutrition.items',
      'lt.domain.nutrition.items',
      'lt.nutrition.totals',
      'lt.domain.nutrition.totals'
    );

  -- Publish tombstones last, while still holding the shared transaction lock.
  INSERT INTO public.user_state AS current_state (user_id, key, value, updated_at, updated_by)
  VALUES (
    p_user_id,
    'pace.nutrition.deleted_ids',
    pg_catalog.jsonb_build_object(day_key, removed_ids),
    committed_at,
    'coach_ai'
  )
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = EXCLUDED.value,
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
  'Atomically removes one account-owned Nutrition day from food_log and all canonical, domain and legacy synchronized projections.';

NOTIFY pgrst, 'reload schema';


-- First-party sync writers must take the same lock before PostgreSQL locks the
-- user_state conflict row. The row triggers below still use try-locks so legacy
-- or direct table writers fail with a retryable serialization error instead of
-- participating in an advisory-lock/row-lock deadlock cycle.
CREATE OR REPLACE FUNCTION public.upsert_user_state_if_newer(
  p_user_id uuid,
  p_key text,
  p_value jsonb,
  p_updated_at timestamptz,
  p_updated_by text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  server_now timestamptz := pg_catalog.clock_timestamp();
  committed_at timestamptz;
  accepted boolean := false;
BEGIN
  IF auth.uid() IS NULL OR auth.uid() <> p_user_id THEN
    RAISE EXCEPTION 'not authorized';
  END IF;
  IF p_key IS NULL OR p_key = '' THEN
    RAISE EXCEPTION 'key is required';
  END IF;
  IF p_updated_by IS NULL OR pg_catalog.length(pg_catalog.btrim(p_updated_by)) = 0 THEN
    RAISE EXCEPTION 'updated_by is required';
  END IF;

  IF p_key IN (
    'pace.nutrition.items',
    'pace.domain.nutrition.items',
    'lt.nutrition.items',
    'lt.domain.nutrition.items',
    'pace.nutrition.deleted_ids'
  ) THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_user_id::text || ':pace.nutrition.deleted_ids', 0)
    );
  END IF;

  INSERT INTO public.user_state (user_id, key, value, updated_at, updated_by)
  VALUES (p_user_id, p_key, p_value, server_now, p_updated_by)
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at,
        updated_by = EXCLUDED.updated_by
    WHERE public.user_state.updated_at < EXCLUDED.updated_at
  RETURNING updated_at INTO committed_at;

  IF FOUND THEN
    accepted := true;
  ELSE
    SELECT updated_at INTO committed_at
    FROM public.user_state
    WHERE user_id = p_user_id AND key = p_key;
  END IF;

  RETURN pg_catalog.jsonb_build_object('accepted', accepted, 'updated_at', committed_at);
END;
$function$;

REVOKE ALL ON FUNCTION public.upsert_user_state_if_newer(uuid, text, jsonb, timestamptz, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_user_state_if_newer(uuid, text, jsonb, timestamptz, text)
  TO authenticated;

COMMENT ON FUNCTION public.upsert_user_state_if_newer(uuid, text, jsonb, timestamptz, text) IS
  'Serializes first-party Nutrition snapshot writes before row locks and filters tombstoned records in the database trigger.';

NOTIFY pgrst, 'reload schema';
