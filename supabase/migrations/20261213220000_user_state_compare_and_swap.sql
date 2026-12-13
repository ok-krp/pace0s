-- Server-side optimistic concurrency for per-account user_state snapshots.
-- p_expected_updated_at is the exact server version last observed by the writing device.
-- NULL means insert-only; a stale/offline client cannot overwrite an unseen row.
CREATE OR REPLACE FUNCTION public.upsert_user_state_cas(
  p_user_id uuid,
  p_key text,
  p_value jsonb,
  p_expected_updated_at timestamp with time zone,
  p_updated_by text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  server_now timestamp with time zone;
  committed_at timestamp with time zone;
  accepted boolean := false;
BEGIN
  IF p_user_id IS NULL OR auth.uid() IS NULL OR auth.uid() <> p_user_id THEN
    RAISE EXCEPTION 'user_state owner mismatch' USING ERRCODE = '42501';
  END IF;

  IF p_key IS NULL OR pg_catalog.length(pg_catalog.btrim(p_key)) = 0 THEN
    RAISE EXCEPTION 'user_state key is required' USING ERRCODE = '22023';
  END IF;

  IF p_updated_by IS NULL OR pg_catalog.length(pg_catalog.btrim(p_updated_by)) = 0 THEN
    RAISE EXCEPTION 'user_state updated_by is required' USING ERRCODE = '22023';
  END IF;

  server_now := greatest(
    pg_catalog.clock_timestamp(),
    coalesce(p_expected_updated_at + interval '1 microsecond', pg_catalog.clock_timestamp())
  );

  IF p_expected_updated_at IS NULL THEN
    INSERT INTO public.user_state (user_id, key, value, updated_at, updated_by)
    VALUES (p_user_id, p_key, p_value, server_now, p_updated_by)
    ON CONFLICT (user_id, key) DO NOTHING
    RETURNING updated_at INTO committed_at;
  ELSE
    UPDATE public.user_state
    SET value = p_value,
        updated_at = server_now,
        updated_by = p_updated_by
    WHERE user_id = p_user_id
      AND key = p_key
      AND updated_at = p_expected_updated_at
    RETURNING updated_at INTO committed_at;
  END IF;

  IF FOUND THEN
    accepted := true;
  ELSE
    SELECT updated_at
    INTO committed_at
    FROM public.user_state
    WHERE user_id = p_user_id AND key = p_key;

    IF NOT FOUND THEN
      -- A missing row is safe to recreate: application-level deletes are
      -- represented by empty/tombstone values, not physical row deletion.
      INSERT INTO public.user_state (user_id, key, value, updated_at, updated_by)
      VALUES (p_user_id, p_key, p_value, server_now, p_updated_by)
      ON CONFLICT (user_id, key) DO NOTHING
      RETURNING updated_at INTO committed_at;

      IF FOUND THEN
        accepted := true;
      ELSE
        SELECT updated_at
        INTO committed_at
        FROM public.user_state
        WHERE user_id = p_user_id AND key = p_key;
      END IF;
    END IF;
  END IF;

  IF committed_at IS NULL THEN
    RAISE EXCEPTION 'user_state compare-and-swap did not return a current version';
  END IF;

  RETURN pg_catalog.jsonb_build_object('accepted', accepted, 'updated_at', committed_at);
END;
$function$;

REVOKE ALL ON FUNCTION public.upsert_user_state_cas(uuid, text, jsonb, timestamp with time zone, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_user_state_cas(uuid, text, jsonb, timestamp with time zone, text)
  TO authenticated;

COMMENT ON FUNCTION public.upsert_user_state_cas(uuid, text, jsonb, timestamp with time zone, text) IS
  'Account-scoped user_state compare-and-swap. p_expected_updated_at is the last server version observed; NULL is insert-only.';
