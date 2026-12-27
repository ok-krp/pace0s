-- A deleted AI-created food_log row sets ai_tool_idempotency.food_log_id to NULL.
-- Replaying that same stable tool key must remain a no-op, not create a new row.
CREATE OR REPLACE FUNCTION public.insert_coach_ai_food_idempotent_v2(
  p_user_id uuid,
  p_conversation_id uuid,
  p_tool_call_id text,
  p_name text,
  p_meal text,
  p_kcal numeric,
  p_protein_g numeric,
  p_carbs_g numeric,
  p_fat_g numeric,
  p_fiber_g numeric,
  p_sugar_g numeric,
  p_sodium_mg numeric,
  p_grams numeric,
  p_meta jsonb DEFAULT NULL
)
RETURNS TABLE(id uuid, log_date date, inserted boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_key text;
  v_claimed_key text;
  v_reserved uuid;
  v_id uuid;
  v_log_date date;
  v_sync_cloud_allowed boolean := false;
BEGIN
  IF auth.uid() IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(lc.opts @> '{"sync_cloud": true}'::jsonb, false)
    INTO v_sync_cloud_allowed
  FROM public.legal_consent AS lc
  WHERE lc.user_id = auth.uid()
    AND lc.eula_version = '2026-07-10'
    AND lc.privacy_version = '2026-07-10'
  ORDER BY lc.consented_at DESC
  LIMIT 1;

  IF NOT COALESCE(v_sync_cloud_allowed, false) THEN
    RAISE EXCEPTION 'cloud sync consent required' USING ERRCODE = '42501';
  END IF;

  IF p_conversation_id IS NULL
     OR p_tool_call_id IS NULL
     OR pg_catalog.btrim(p_tool_call_id) = ''
     OR p_name IS NULL
     OR pg_catalog.btrim(p_name) = ''
     OR p_meal IS NULL
     OR pg_catalog.btrim(p_meal) = ''
     OR p_kcal IS NULL OR p_kcal < 0
     OR p_protein_g IS NULL OR p_protein_g < 0
     OR p_carbs_g IS NULL OR p_carbs_g < 0
     OR p_fat_g IS NULL OR p_fat_g < 0
     OR COALESCE(p_fiber_g, 0) < 0
     OR COALESCE(p_sugar_g, 0) < 0
     OR COALESCE(p_sodium_mg, 0) < 0
     OR p_grams IS NULL OR p_grams <= 0
     OR (p_meta IS NOT NULL AND pg_catalog.jsonb_typeof(p_meta) <> 'object') THEN
    RAISE EXCEPTION 'invalid nutrition entry' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.ai_conversations AS conversation
    WHERE conversation.id = p_conversation_id
      AND conversation.user_id = p_user_id
      AND conversation.agent_type = 'coach'
  ) THEN
    RAISE EXCEPTION 'conversation not owned by caller' USING ERRCODE = '42501';
  END IF;

  v_key := p_conversation_id::text || ':' || p_tool_call_id;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_key, 0)
  );

  -- RETURNING distinguishes a newly claimed key from an existing key whose
  -- food_log_id became NULL after an explicit deletion.
  INSERT INTO public.ai_tool_idempotency (
    idempotency_key, user_id, conversation_id, tool_name
  )
  VALUES (v_key, p_user_id, p_conversation_id, 'add_food')
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING idempotency_key INTO v_claimed_key;

  IF NOT FOUND THEN
    SELECT idempotency.food_log_id
      INTO v_reserved
    FROM public.ai_tool_idempotency AS idempotency
    WHERE idempotency.idempotency_key = v_key
      AND idempotency.user_id = p_user_id
      AND idempotency.conversation_id = p_conversation_id
      AND idempotency.tool_name = 'add_food';

    IF v_reserved IS NULL THEN
      -- This exact AI action was already consumed and its row was deleted.
      -- Returning no row makes a replay fail closed instead of re-adding it.
      RETURN;
    END IF;

    SELECT food.id, food.log_date
      INTO v_id, v_log_date
    FROM public.food_log AS food
    WHERE food.id = v_reserved
      AND food.user_id = p_user_id;

    IF v_id IS NOT NULL THEN
      RETURN QUERY SELECT v_id, v_log_date, false;
    END IF;
    RETURN;
  END IF;

  INSERT INTO public.food_log (
    user_id, name, meal, kcal, protein_g, carbs_g, fat_g,
    fiber_g, sugar_g, sodium_mg, source, meta
  )
  VALUES (
    p_user_id,
    pg_catalog.btrim(p_name) || ' (' || pg_catalog.round(p_grams)::text || ' g)',
    pg_catalog.btrim(p_meal),
    p_kcal, p_protein_g, p_carbs_g, p_fat_g,
    p_fiber_g, p_sugar_g, p_sodium_mg, 'coach_ai',
    COALESCE(p_meta, '{}'::jsonb)
  )
  RETURNING food_log.id, food_log.log_date INTO v_id, v_log_date;

  UPDATE public.ai_tool_idempotency AS idempotency
    SET food_log_id = v_id
  WHERE idempotency.idempotency_key = v_key
    AND idempotency.user_id = p_user_id
    AND idempotency.conversation_id = p_conversation_id
    AND idempotency.tool_name = 'add_food';

  RETURN QUERY SELECT v_id, v_log_date, true;
END;
$function$;

REVOKE ALL ON FUNCTION public.insert_coach_ai_food_idempotent_v2(
  uuid, uuid, text, text, text, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric, jsonb
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.insert_coach_ai_food_idempotent_v2(
  uuid, uuid, text, text, text, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric, jsonb
) TO authenticated;

COMMENT ON FUNCTION public.insert_coach_ai_food_idempotent_v2(
  uuid, uuid, text, text, text, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric, jsonb
) IS 'Idempotently appends one AI food row and refuses to recreate a row after that exact tool action has been deleted.';

NOTIFY pgrst, 'reload schema';
