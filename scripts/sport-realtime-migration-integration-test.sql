\set ON_ERROR_STOP on

-- Disposable PostgreSQL fixture. This test never connects to Supabase.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
END;
$roles$;

CREATE SCHEMA pace_private;
CREATE SCHEMA realtime;

CREATE TABLE realtime.sent_messages (
  payload jsonb NOT NULL,
  event_name text NOT NULL,
  topic text NOT NULL,
  is_private boolean NOT NULL
);

CREATE FUNCTION realtime.send(jsonb, text, text, boolean)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $send$
BEGIN
  INSERT INTO realtime.sent_messages(payload, event_name, topic, is_private)
  VALUES ($1, $2, $3, $4);
END;
$send$;

CREATE TABLE public.sport_exercises (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);
CREATE TABLE public.sport_programs (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);
CREATE TABLE public.sport_workout_sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);
CREATE TABLE public.sport_progression_targets (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);
CREATE TABLE public.sport_program_items (
  id uuid PRIMARY KEY,
  program_id uuid NOT NULL REFERENCES public.sport_programs(id) ON DELETE CASCADE
);
CREATE TABLE public.sport_workout_exercises (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES public.sport_workout_sessions(id) ON DELETE CASCADE,
  exercise_id uuid NOT NULL REFERENCES public.sport_exercises(id)
);
CREATE TABLE public.sport_workout_sets (
  id uuid PRIMARY KEY,
  workout_exercise_id uuid NOT NULL REFERENCES public.sport_workout_exercises(id) ON DELETE CASCADE
);

-- Reproduce the two legacy triggers currently installed on PaceOS Preview.
-- The migration must safely replace the function and expand coverage.
CREATE FUNCTION pace_private.broadcast_sport_data_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $legacy$
DECLARE
  v_user_id uuid;
  v_record_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_user_id := OLD.user_id;
    v_record_id := OLD.id;
  ELSE
    v_user_id := NEW.user_id;
    v_record_id := NEW.id;
  END IF;

  PERFORM realtime.send(
    pg_catalog.jsonb_build_object('table', TG_TABLE_NAME, 'id', v_record_id, 'operation', TG_OP),
    'sport_data_changed',
    'pace-user-state:' || v_user_id::text,
    true
  );
  RETURN NULL;
END;
$legacy$;

REVOKE ALL ON FUNCTION pace_private.broadcast_sport_data_changed()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER sport_workout_sessions_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_workout_sessions
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();
CREATE TRIGGER sport_progression_targets_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_progression_targets
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

-- Applying the new migration must upgrade the old trigger set cleanly.
\ir ../supabase/migrations/20261212220000_broadcast_sport_data_changes.sql
-- Re-apply once to verify DROP/CREATE idempotence.
\ir ../supabase/migrations/20261212220000_broadcast_sport_data_changes.sql

DO $verify$
DECLARE
  v_user_a constant uuid := '00000000-0000-4000-8000-000000000001';
  v_user_b constant uuid := '00000000-0000-4000-8000-000000000002';
  v_topics text[];
  v_trigger_count integer;
  v_function record;
BEGIN
  SELECT pg_catalog.count(*) INTO v_trigger_count
  FROM pg_catalog.pg_trigger AS t
  JOIN pg_catalog.pg_class AS c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE NOT t.tgisinternal
    AND n.nspname = 'public'
    AND t.tgname IN (
      'sport_workout_sessions_broadcast_event',
      'sport_progression_targets_broadcast_event',
      'sport_exercises_broadcast_event',
      'sport_programs_broadcast_event',
      'sport_program_items_broadcast_event',
      'sport_workout_exercises_broadcast_event',
      'sport_workout_sets_broadcast_event'
    );

  IF v_trigger_count <> 7 THEN
    RAISE EXCEPTION 'Expected 7 Sport broadcast triggers, got %', v_trigger_count;
  END IF;

  SELECT p.prosecdef, p.proconfig, p.proacl, p.proowner
  INTO v_function
  FROM pg_catalog.pg_proc AS p
  WHERE p.oid = 'pace_private.broadcast_sport_data_changed()'::regprocedure;

  IF NOT v_function.prosecdef THEN
    RAISE EXCEPTION 'Sport broadcast trigger must be SECURITY DEFINER';
  END IF;
  IF NOT (COALESCE(v_function.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'Sport broadcast function must pin an empty search_path: %', v_function.proconfig;
  END IF;
  IF pg_catalog.has_function_privilege('anon', 'pace_private.broadcast_sport_data_changed()', 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', 'pace_private.broadcast_sport_data_changed()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Application roles must not execute the trigger function directly';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(COALESCE(v_function.proacl, pg_catalog.acldefault('f', v_function.proowner))) AS acl
    WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'PUBLIC must not execute the trigger function';
  END IF;

  -- One INSERT per normalized Sport table must publish to the correct owner.
  INSERT INTO public.sport_exercises(id, user_id)
  VALUES ('10000000-0000-4000-8000-000000000010', v_user_a),
         ('10000000-0000-4000-8000-000000000011', v_user_b);
  INSERT INTO public.sport_programs(id, user_id)
  VALUES ('20000000-0000-4000-8000-000000000020', v_user_a),
         ('20000000-0000-4000-8000-000000000021', v_user_b);
  INSERT INTO public.sport_workout_sessions(id, user_id)
  VALUES ('30000000-0000-4000-8000-000000000030', v_user_a),
         ('30000000-0000-4000-8000-000000000031', v_user_b);
  INSERT INTO public.sport_progression_targets(id, user_id)
  VALUES ('40000000-0000-4000-8000-000000000040', v_user_a);
  INSERT INTO public.sport_program_items(id, program_id)
  VALUES ('50000000-0000-4000-8000-000000000050', '20000000-0000-4000-8000-000000000020');
  INSERT INTO public.sport_workout_exercises(id, session_id, exercise_id)
  VALUES ('60000000-0000-4000-8000-000000000060', '30000000-0000-4000-8000-000000000030', '10000000-0000-4000-8000-000000000010'),
         ('60000000-0000-4000-8000-000000000061', '30000000-0000-4000-8000-000000000031', '10000000-0000-4000-8000-000000000011');
  INSERT INTO public.sport_workout_sets(id, workout_exercise_id)
  VALUES ('70000000-0000-4000-8000-000000000070', '60000000-0000-4000-8000-000000000060');

  IF (SELECT pg_catalog.count(*) FROM realtime.sent_messages) <> 11 THEN
    RAISE EXCEPTION 'Expected 11 insert notifications across all normalized Sport tables, got %',
      (SELECT pg_catalog.count(*) FROM realtime.sent_messages);
  END IF;
  IF EXISTS (
    SELECT 1 FROM realtime.sent_messages AS m
    WHERE m.event_name <> 'sport_data_changed'
       OR is_private IS DISTINCT FROM true
       OR (SELECT pg_catalog.count(*) FROM pg_catalog.jsonb_object_keys(m.payload)) <> 3
       OR NOT (m.payload ? 'table' AND m.payload ? 'id' AND m.payload ? 'operation')
       OR m.payload ? 'user_id'
       OR m.payload ? 'workout'
  ) THEN
    RAISE EXCEPTION 'Broadcast payload must be private and contain only table, id and operation metadata';
  END IF;
  IF EXISTS (
    WITH expected(table_name, record_id, owner_id) AS (
      VALUES
        ('sport_exercises', '10000000-0000-4000-8000-000000000010'::uuid, v_user_a),
        ('sport_exercises', '10000000-0000-4000-8000-000000000011'::uuid, v_user_b),
        ('sport_programs', '20000000-0000-4000-8000-000000000020'::uuid, v_user_a),
        ('sport_programs', '20000000-0000-4000-8000-000000000021'::uuid, v_user_b),
        ('sport_workout_sessions', '30000000-0000-4000-8000-000000000030'::uuid, v_user_a),
        ('sport_workout_sessions', '30000000-0000-4000-8000-000000000031'::uuid, v_user_b),
        ('sport_progression_targets', '40000000-0000-4000-8000-000000000040'::uuid, v_user_a),
        ('sport_program_items', '50000000-0000-4000-8000-000000000050'::uuid, v_user_a),
        ('sport_workout_exercises', '60000000-0000-4000-8000-000000000060'::uuid, v_user_a),
        ('sport_workout_exercises', '60000000-0000-4000-8000-000000000061'::uuid, v_user_b),
        ('sport_workout_sets', '70000000-0000-4000-8000-000000000070'::uuid, v_user_a)
    )
    SELECT 1
    FROM expected AS e
    WHERE (
      SELECT pg_catalog.count(*)
      FROM realtime.sent_messages AS m
      WHERE m.payload->>'table' = e.table_name
        AND m.payload->>'id' = e.record_id::text
        AND m.topic = 'pace-user-state:' || e.owner_id::text
        AND m.event_name = 'sport_data_changed'
        AND m.is_private IS TRUE
    ) <> 1
  ) THEN
    RAISE EXCEPTION 'Each INSERT must notify exactly the account that owns its normalized row';
  END IF;
  -- Moving child rows between parents owned by different accounts notifies both.
  TRUNCATE realtime.sent_messages;
  UPDATE public.sport_program_items
  SET program_id = '20000000-0000-4000-8000-000000000021'
  WHERE id = '50000000-0000-4000-8000-000000000050';
  SELECT pg_catalog.array_agg(topic ORDER BY topic) INTO v_topics
  FROM realtime.sent_messages;
  IF v_topics IS DISTINCT FROM ARRAY[
    'pace-user-state:' || v_user_a::text,
    'pace-user-state:' || v_user_b::text
  ] THEN
    RAISE EXCEPTION 'Program item owner transfer should notify both accounts, got %', v_topics;
  END IF;

  TRUNCATE realtime.sent_messages;
  UPDATE public.sport_workout_sets
  SET workout_exercise_id = '60000000-0000-4000-8000-000000000061'
  WHERE id = '70000000-0000-4000-8000-000000000070';
  SELECT pg_catalog.array_agg(topic ORDER BY topic) INTO v_topics
  FROM realtime.sent_messages;
  IF v_topics IS DISTINCT FROM ARRAY[
    'pace-user-state:' || v_user_a::text,
    'pace-user-state:' || v_user_b::text
  ] THEN
    RAISE EXCEPTION 'Workout set owner transfer should notify both accounts, got %', v_topics;
  END IF;

  TRUNCATE realtime.sent_messages;
  UPDATE public.sport_workout_exercises
  SET session_id = '30000000-0000-4000-8000-000000000031'
  WHERE id = '60000000-0000-4000-8000-000000000060';
  SELECT pg_catalog.array_agg(topic ORDER BY topic) INTO v_topics
  FROM realtime.sent_messages;
  IF v_topics IS DISTINCT FROM ARRAY[
    'pace-user-state:' || v_user_a::text,
    'pace-user-state:' || v_user_b::text
  ] THEN
    RAISE EXCEPTION 'Workout exercise owner transfer should notify both accounts, got %', v_topics;
  END IF;

  -- DELETE uses the OLD parent chain and remains account-scoped.
  TRUNCATE realtime.sent_messages;
  DELETE FROM public.sport_program_items WHERE id = '50000000-0000-4000-8000-000000000050';
  DELETE FROM public.sport_workout_sets WHERE id = '70000000-0000-4000-8000-000000000070';
  DELETE FROM public.sport_workout_exercises WHERE id = '60000000-0000-4000-8000-000000000060';
  IF (SELECT pg_catalog.count(*) FROM realtime.sent_messages) <> 3 THEN
    RAISE EXCEPTION 'Expected three DELETE notifications from child tables, got %',
      (SELECT pg_catalog.count(*) FROM realtime.sent_messages);
  END IF;
  IF EXISTS (
    SELECT 1 FROM realtime.sent_messages
    WHERE topic <> 'pace-user-state:' || v_user_b::text
       OR payload->>'operation' <> 'DELETE'
  ) THEN
    RAISE EXCEPTION 'DELETE notifications must resolve the current former owner from OLD parent rows';
  END IF;
END;
$verify$;

SELECT 'sport realtime migration integration test: PASS' AS result;
