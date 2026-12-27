\set ON_ERROR_STOP on

BEGIN;

-- Disposable PostgreSQL contract test. This file must never target Supabase.
CREATE SCHEMA IF NOT EXISTS auth;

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

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
  SELECT NULLIF(pg_catalog.current_setting('request.jwt.claim.sub', true), '')::uuid;
$function$;

CREATE TABLE IF NOT EXISTS public.user_state (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  key text NOT NULL,
  value jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  UNIQUE (user_id, key)
);

CREATE TABLE IF NOT EXISTS public.food_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  log_date date NOT NULL DEFAULT CURRENT_DATE,
  name text NOT NULL,
  meal text NOT NULL DEFAULT 'Déjeuner',
  kcal numeric NOT NULL DEFAULT 0,
  protein_g numeric NOT NULL DEFAULT 0,
  carbs_g numeric NOT NULL DEFAULT 0,
  fat_g numeric NOT NULL DEFAULT 0,
  fiber_g numeric NOT NULL DEFAULT 0,
  sugar_g numeric NOT NULL DEFAULT 0,
  sodium_mg numeric NOT NULL DEFAULT 0,
  source text NOT NULL DEFAULT 'coach_ai',
  meta jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS public.legal_consent (
  user_id uuid NOT NULL,
  eula_version text NOT NULL,
  privacy_version text NOT NULL,
  opts jsonb NOT NULL,
  consented_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.food_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.legal_consent ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS test_nutrition_consent_owner ON public.legal_consent;
CREATE POLICY test_nutrition_consent_owner ON public.legal_consent
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
DROP POLICY IF EXISTS test_nutrition_state_owner ON public.user_state;
DROP POLICY IF EXISTS test_nutrition_food_owner ON public.food_log;
CREATE POLICY test_nutrition_state_owner ON public.user_state
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
CREATE POLICY test_nutrition_food_owner ON public.food_log
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_state TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.food_log TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.legal_consent TO authenticated;

\ir ../supabase/migrations/20261227120000_clear_coach_ai_nutrition_day.sql

-- Minimal idempotency schema for the follow-up replay-protection migration.
CREATE TABLE public.ai_conversations (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  agent_type text NOT NULL
);
CREATE TABLE public.ai_tool_idempotency (
  idempotency_key text PRIMARY KEY,
  user_id uuid NOT NULL,
  conversation_id uuid NOT NULL REFERENCES public.ai_conversations(id) ON DELETE CASCADE,
  tool_name text NOT NULL,
  food_log_id uuid REFERENCES public.food_log(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
\ir ../supabase/migrations/20261227133000_prevent_deleted_ai_food_idempotency_replay.sql

INSERT INTO public.legal_consent(user_id, eula_version, privacy_version, opts, consented_at) VALUES
  ('00000000-0000-4000-8000-000000000101', '2026-07-10', '2026-07-10', '{"sync_cloud":true}'::jsonb, '2026-12-19T12:00:00Z'),
  ('00000000-0000-4000-8000-000000000102', '2026-07-10', '2026-07-10', '{"sync_cloud":true}'::jsonb, '2026-12-19T12:00:00Z');

INSERT INTO public.food_log(id, user_id, log_date, name) VALUES
  ('00000000-0000-4000-8000-000000002001', '00000000-0000-4000-8000-000000000101', '2026-12-19', 'Tartine Écolier'),
  ('00000000-0000-4000-8000-000000002002', '00000000-0000-4000-8000-000000000101', '2026-12-19', 'Deuxième tartine'),
  ('00000000-0000-4000-8000-000000002003', '00000000-0000-4000-8000-000000000101', '2026-12-18', 'Repas veille'),
  ('00000000-0000-4000-8000-000000002010', '00000000-0000-4000-8000-000000000102', '2026-12-19', 'Repas autre compte');

INSERT INTO public.user_state(user_id, key, value, updated_at, updated_by) VALUES
  (
    '00000000-0000-4000-8000-000000000101',
    'pace.nutrition.items',
    '{
      "2026-12-19": [
        {"id":"00000000-0000-4000-8000-000000002001","name":"Tartine Écolier"},
        {"id":"00000000-0000-4000-8000-000000002002","name":"Deuxième tartine"},
        {"id":"legacy-native-2026-12-19","name":"Ancienne entrée native"}
      ],
      "2026-12-18": [
        {"id":"00000000-0000-4000-8000-000000002003","name":"Repas veille"}
      ]
    }'::jsonb,
    '2026-12-18T10:00:00Z',
    'device-a'
  ),
  (
    '00000000-0000-4000-8000-000000000101',
    'pace.nutrition.totals',
    '{
      "2026-12-19":{"kcal":900,"p":30,"c":100,"f":20},
      "2026-12-18":{"kcal":500,"p":20,"c":60,"f":15}
    }'::jsonb,
    '2026-12-18T10:00:00Z',
    'device-a'
  ),
  (
    '00000000-0000-4000-8000-000000000101',
    'pace.domain.nutrition.items',
    '{
      "version":1,
      "updatedAt":"2026-12-18T10:00:00Z",
      "mutationId":"domain-device-a",
      "value":{
        "2026-12-19":[
          {"id":"00000000-0000-4000-8000-000000002001","name":"Tartine Écolier"},
          {"id":"00000000-0000-4000-8000-000000002002","name":"Deuxième tartine"},
          {"id":"legacy-native-2026-12-19","name":"Ancienne entrée native"}
        ],
        "2026-12-18":[
          {"id":"00000000-0000-4000-8000-000000002003","name":"Repas veille"}
        ]
      }
    }'::jsonb,
    '2026-12-18T10:00:00Z',
    'device-a'
  ),
  (
    '00000000-0000-4000-8000-000000000101',
    'pace.domain.nutrition.totals',
    '{
      "version":1,
      "updatedAt":"2026-12-18T10:00:00Z",
      "mutationId":"domain-totals-device-a",
      "value":{
        "2026-12-19":{"kcal":900,"p":30,"c":100,"f":20},
        "2026-12-18":{"kcal":500,"p":20,"c":60,"f":15}
      }
    }'::jsonb,
    '2026-12-18T10:00:00Z',
    'device-a'
  ),
  (
    '00000000-0000-4000-8000-000000000101',
    'pace.nutrition.deleted_ids',
    '{
      "2026-12-19":["previously-deleted-id"],
      "2026-12-18":["yesterday-deleted-id"]
    }'::jsonb,
    '2026-12-18T10:00:00Z',
    'device-a'
  ),
  (
    '00000000-0000-4000-8000-000000000102',
    'pace.nutrition.items',
    '{"2026-12-19":[{"id":"00000000-0000-4000-8000-000000002010","name":"Autre compte"}]}'::jsonb,
    '2026-12-18T10:00:00Z',
    'device-b'
  );

SET ROLE authenticated;

DO $verify$
DECLARE
  v_user_a constant uuid := '00000000-0000-4000-8000-000000000101';
  v_user_b constant uuid := '00000000-0000-4000-8000-000000000102';
  v_today constant date := '2026-12-19';
  v_result jsonb;
  v_items jsonb;
  v_totals jsonb;
  v_domain_items jsonb;
  v_domain_totals jsonb;
  v_tombstones jsonb;
  v_updated_at timestamptz;
BEGIN
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user_a::text, true);

  SELECT updated_at INTO v_updated_at
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.nutrition.items';

  v_result := public.clear_coach_ai_nutrition_day_v1(v_user_a, v_today);
  IF v_result ->> 'log_date' <> '2026-12-19'
     OR (v_result ->> 'deleted_count')::integer <> 2
     OR (v_result ->> 'tombstoned_count')::integer <> 3
     OR v_result ->> 'state_cleared' <> 'true' THEN
    RAISE EXCEPTION 'Unexpected clear-day response: %', v_result;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.food_log
    WHERE user_id = v_user_a AND log_date = v_today
  ) THEN
    RAISE EXCEPTION 'The requested day still has canonical food_log rows';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.food_log
    WHERE user_id = v_user_a AND log_date = DATE '2026-12-18'
  ) THEN
    RAISE EXCEPTION 'A meal on another date was deleted';
  END IF;

  SELECT value INTO v_items
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.nutrition.items';
  IF v_items IS DISTINCT FROM
    '{"2026-12-18":[{"id":"00000000-0000-4000-8000-000000002003","name":"Repas veille"}]}'::jsonb THEN
    RAISE EXCEPTION 'The items projection did not preserve exactly the other date: %', v_items;
  END IF;

  SELECT value INTO v_totals
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.nutrition.totals';
  IF v_totals IS DISTINCT FROM
    '{"2026-12-18":{"kcal":500,"p":20,"c":60,"f":15}}'::jsonb THEN
    RAISE EXCEPTION 'The totals projection did not preserve exactly the other date: %', v_totals;
  END IF;

  SELECT value INTO v_domain_items
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.domain.nutrition.items';
  IF v_domain_items -> 'value' IS DISTINCT FROM
    '{"2026-12-18":[{"id":"00000000-0000-4000-8000-000000002003","name":"Repas veille"}]}'::jsonb THEN
    RAISE EXCEPTION 'The domain items envelope was not cleared while preserving the other date: %', v_domain_items;
  END IF;

  SELECT value INTO v_domain_totals
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.domain.nutrition.totals';
  IF v_domain_totals -> 'value' IS DISTINCT FROM
    '{"2026-12-18":{"kcal":500,"p":20,"c":60,"f":15}}'::jsonb THEN
    RAISE EXCEPTION 'The domain totals envelope was not cleared while preserving the other date: %', v_domain_totals;
  END IF;

  SELECT value INTO v_tombstones
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.nutrition.deleted_ids';
  IF NOT (v_tombstones -> '2026-12-19' ? '00000000-0000-4000-8000-000000002001')
     OR NOT (v_tombstones -> '2026-12-19' ? '00000000-0000-4000-8000-000000002002')
     OR NOT (v_tombstones -> '2026-12-19' ? 'legacy-native-2026-12-19')
     OR NOT (v_tombstones -> '2026-12-19' ? 'previously-deleted-id')
     OR NOT (v_tombstones -> '2026-12-18' ? 'yesterday-deleted-id') THEN
    RAISE EXCEPTION 'Remote tombstones did not include deleted IDs while preserving prior dates: %', v_tombstones;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.user_state
    WHERE user_id = v_user_a AND key = 'pace.nutrition.items'
      AND updated_at > v_updated_at
  ) THEN
    RAISE EXCEPTION 'Clearing the items projection must advance its server version';
  END IF;

  -- A single-item delete writes a partial tombstone payload. The trigger
  -- must merge it atomically without overwriting whole-day tombstones.
  v_result := public.delete_coach_ai_nutrition_items_v1(
    v_user_a,
    ARRAY['00000000-0000-4000-8000-000000002005'::uuid],
    v_today
  );
  IF (v_result ->> 'deleted_count')::integer <> 0
     OR (v_result ->> 'tombstoned_count')::integer <> 1 THEN
    RAISE EXCEPTION 'Single-item delete RPC did not tombstone a pending UUID: %', v_result;
  END IF;

  SELECT value INTO v_tombstones
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.nutrition.deleted_ids';
  IF NOT (v_tombstones -> '2026-12-19' ? 'previously-deleted-id')
     OR NOT (v_tombstones -> '2026-12-19' ? '00000000-0000-4000-8000-000000002005')
     OR NOT (v_tombstones -> '2026-12-18' ? 'yesterday-deleted-id') THEN
    RAISE EXCEPTION 'A single-item tombstone overwrote existing whole-day tombstones: %', v_tombstones;
  END IF;

  BEGIN
    INSERT INTO public.food_log(id, user_id, log_date, name)
    VALUES ('00000000-0000-4000-8000-000000002005', v_user_a, v_today, 'Stale single-item replay');
    RAISE EXCEPTION 'A single-item tombstoned ID was unexpectedly reinserted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- A delayed client must not resurrect a deleted canonical row, while a
  -- genuinely new UUID on the same day remains a valid new Nutrition entry.
  BEGIN
    INSERT INTO public.food_log(id, user_id, log_date, name)
    VALUES ('00000000-0000-4000-8000-000000002001', v_user_a, v_today, 'Stale replay');
    RAISE EXCEPTION 'A tombstoned food_log ID was unexpectedly reinserted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  INSERT INTO public.food_log(id, user_id, log_date, name)
  VALUES ('00000000-0000-4000-8000-000000002004', v_user_a, v_today, 'Nouvelle entrée après suppression');

  -- A stale raw or domain snapshot is filtered at the database boundary:
  -- deleted IDs are removed, while a new item for the same day is preserved.
  INSERT INTO public.user_state(user_id, key, value, updated_at, updated_by)
  VALUES (
    v_user_a,
    'pace.nutrition.items',
    '{
      "2026-12-19":[
        {"id":"00000000-0000-4000-8000-000000002001","name":"Stale replay"},
        {"id":"00000000-0000-4000-8000-000000002004","name":"Nouvelle entrée après suppression"}
      ],
      "2026-12-18":[{"id":"00000000-0000-4000-8000-000000002003","name":"Repas veille"}]
    }'::jsonb,
    pg_catalog.clock_timestamp(),
    'stale-device'
  )
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at,
        updated_by = EXCLUDED.updated_by;

  SELECT value INTO v_items
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.nutrition.items';
  IF v_items -> '2026-12-19' IS DISTINCT FROM
    '[{"id":"00000000-0000-4000-8000-000000002004","name":"Nouvelle entrée après suppression"}]'::jsonb THEN
    RAISE EXCEPTION 'The raw snapshot trigger did not remove the deleted ID or preserve the new ID: %', v_items;
  END IF;

  -- Direct UPDATE statements must receive the same protection as upserts.
  UPDATE public.user_state
  SET value = jsonb_build_object(
        '2026-12-19', jsonb_build_array(
          jsonb_build_object('id', '00000000-0000-4000-8000-000000002001', 'name', 'Stale direct update'),
          jsonb_build_object('id', '00000000-0000-4000-8000-000000002004', 'name', 'Nouvelle entrée après suppression')
        ),
        '2026-12-18', jsonb_build_array(
          jsonb_build_object('id', '00000000-0000-4000-8000-000000002003', 'name', 'Repas veille')
        )
      ),
      updated_at = pg_catalog.clock_timestamp(),
      updated_by = 'stale-direct-update'
  WHERE user_id = v_user_a AND key = 'pace.nutrition.items';

  SELECT value INTO v_items
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.nutrition.items';
  IF v_items -> '2026-12-19' IS DISTINCT FROM
    '[{"id":"00000000-0000-4000-8000-000000002004","name":"Nouvelle entrée après suppression"}]'::jsonb THEN
    RAISE EXCEPTION 'A direct raw snapshot UPDATE bypassed tombstone filtering: %', v_items;
  END IF;

  -- The regular authenticated sync RPC acquires the tombstone lock before
  -- PostgreSQL takes the conflicting user_state row lock.
  v_result := public.upsert_user_state_if_newer(
    v_user_a,
    'pace.nutrition.items',
    jsonb_build_object(
      '2026-12-19',
      jsonb_build_array(
        jsonb_build_object('id', '00000000-0000-4000-8000-000000002001', 'name', 'Stale RPC replay'),
        jsonb_build_object('id', '00000000-0000-4000-8000-000000002004', 'name', 'Nouvelle entrée après suppression')
      )
    ),
    pg_catalog.clock_timestamp(),
    'sync-lock-order-test'
  );
  IF (v_result ->> 'accepted')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'The ordinary cloud-sync RPC rejected a valid Nutrition snapshot: %', v_result;
  END IF;
  SELECT value INTO v_items
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.nutrition.items';
  IF v_items -> '2026-12-19' IS DISTINCT FROM
    '[{"id":"00000000-0000-4000-8000-000000002004","name":"Nouvelle entrée après suppression"}]'::jsonb THEN
    RAISE EXCEPTION 'The ordinary cloud-sync RPC did not preserve tombstone filtering: %', v_items;
  END IF;

  INSERT INTO public.user_state(user_id, key, value, updated_at, updated_by)
  VALUES (
    v_user_a,
    'pace.domain.nutrition.items',
    jsonb_build_object(
      'version', 1,
      'updatedAt', '2026-12-19T14:00:00Z',
      'mutationId', 'stale-domain-device',
      'value', '{
        "2026-12-19":[
          {"id":"00000000-0000-4000-8000-000000002001","name":"Stale replay"},
          {"id":"00000000-0000-4000-8000-000000002004","name":"Nouvelle entrée après suppression"}
        ],
        "2026-12-18":[{"id":"00000000-0000-4000-8000-000000002003","name":"Repas veille"}]
      }'::jsonb
    ),
    pg_catalog.clock_timestamp(),
    'stale-domain-device'
  )
  ON CONFLICT (user_id, key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at,
        updated_by = EXCLUDED.updated_by;

  SELECT value INTO v_domain_items
  FROM public.user_state
  WHERE user_id = v_user_a AND key = 'pace.domain.nutrition.items';
  IF v_domain_items -> 'value' -> '2026-12-19' IS DISTINCT FROM
    '[{"id":"00000000-0000-4000-8000-000000002004","name":"Nouvelle entrée après suppression"}]'::jsonb THEN
    RAISE EXCEPTION 'The domain snapshot trigger did not remove the deleted ID or preserve the new ID: %', v_domain_items;
  END IF;

  -- The same atomic RPC must delete a currently existing single item and
  -- leave a tombstone that rejects any delayed replay of its UUID.
  v_result := public.delete_coach_ai_nutrition_items_v1(
    v_user_a,
    ARRAY['00000000-0000-4000-8000-000000002004'::uuid],
    v_today
  );
  IF (v_result ->> 'deleted_count')::integer <> 1
     OR (v_result ->> 'tombstoned_count')::integer <> 1 THEN
    RAISE EXCEPTION 'Single-item deletion RPC did not delete and tombstone the existing row: %', v_result;
  END IF;
  BEGIN
    INSERT INTO public.food_log(id, user_id, log_date, name)
    VALUES ('00000000-0000-4000-8000-000000002004', v_user_a, v_today, 'Stale single-item replay');
    RAISE EXCEPTION 'A deleted single-item ID was unexpectedly reinserted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- A genuinely new UUID after the single-item deletion remains valid. A
  -- subsequent whole-day clear must remove it, and its replay must be a no-op.
  INSERT INTO public.food_log(id, user_id, log_date, name)
  VALUES ('00000000-0000-4000-8000-000000002006', v_user_a, v_today, 'Nouvelle entrée après suppression individuelle');
  v_result := public.clear_coach_ai_nutrition_day_v1(v_user_a, v_today);
  IF (v_result ->> 'deleted_count')::integer <> 1 THEN
    RAISE EXCEPTION 'A later legitimate entry must be removable by a new day clear: %', v_result;
  END IF;
  v_result := public.clear_coach_ai_nutrition_day_v1(v_user_a, v_today);
  IF (v_result ->> 'deleted_count')::integer <> 0 THEN
    RAISE EXCEPTION 'A repeated clear should not delete additional canonical rows: %', v_result;
  END IF;

  -- The latest consent snapshot is authoritative for cloud deletion.
  INSERT INTO public.legal_consent(user_id, eula_version, privacy_version, opts, consented_at)
  VALUES (v_user_a, '2026-07-10', '2026-07-10', '{"sync_cloud":false}'::jsonb, '2026-12-19T13:00:00Z');
  BEGIN
    PERFORM public.clear_coach_ai_nutrition_day_v1(v_user_a, DATE '2026-12-18');
    RAISE EXCEPTION 'Day deletion unexpectedly succeeded after cloud-sync consent was revoked';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  IF NOT EXISTS (
    SELECT 1 FROM public.food_log
    WHERE user_id = v_user_a AND log_date = DATE '2026-12-18'
  ) THEN
    RAISE EXCEPTION 'A refused deletion modified data after consent was revoked';
  END IF;

  -- A second account cannot invoke the RPC against the first account.
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user_b::text, true);
  BEGIN
    PERFORM public.clear_coach_ai_nutrition_day_v1(v_user_a, v_today);
    RAISE EXCEPTION 'Cross-account day deletion unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM public.food_log
    WHERE user_id = v_user_b AND log_date = v_today
  ) THEN
    RAISE EXCEPTION 'Another account Nutrition data was modified';
  END IF;
END;
$verify$;

RESET ROLE;

-- Seed the replay fixture as the database owner, then exercise only the RPCs
-- as authenticated so table grants and function ACLs are tested separately.
SELECT pg_catalog.set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000101', true);
INSERT INTO public.legal_consent(user_id, eula_version, privacy_version, opts, consented_at)
VALUES ('00000000-0000-4000-8000-000000000101', '2026-07-10', '2026-07-10', '{"sync_cloud":true}'::jsonb, '2026-12-19T14:00:00Z');
INSERT INTO public.ai_conversations(id, user_id, agent_type)
VALUES ('00000000-0000-4000-8000-000000000301', '00000000-0000-4000-8000-000000000101', 'coach');
INSERT INTO public.food_log(id, user_id, log_date, name, meal)
VALUES ('00000000-0000-4000-8000-000000002007', '00000000-0000-4000-8000-000000000101', DATE '2026-12-19', 'Riz poulet (300 g)', 'Déjeuner');
INSERT INTO public.ai_tool_idempotency(idempotency_key, user_id, conversation_id, tool_name, food_log_id)
VALUES ('00000000-0000-4000-8000-000000000301:stable-tool-key', '00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000301', 'add_food', '00000000-0000-4000-8000-000000002007');

SET LOCAL ROLE authenticated;
DO $replay$
DECLARE
  v_user uuid := '00000000-0000-4000-8000-000000000101';
  v_conversation uuid := '00000000-0000-4000-8000-000000000301';
  v_deleted_food uuid := '00000000-0000-4000-8000-000000002007';
  v_replay_id uuid;
  v_new_id uuid;
  v_inserted boolean;
  v_rows integer;
BEGIN
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user::text, true);

  -- A replay while the canonical row exists returns that same row as a no-op.
  SELECT id, inserted INTO v_replay_id, v_inserted
  FROM public.insert_coach_ai_food_idempotent_v2(
    v_user, v_conversation, 'stable-tool-key', 'Riz poulet', 'Déjeuner',
    550, 40, 65, 12, 4, 3, 500, 300, '{}'::jsonb
  );
  IF v_replay_id IS DISTINCT FROM v_deleted_food OR v_inserted IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Existing idempotency key did not return the original row: %, %', v_replay_id, v_inserted;
  END IF;

  -- Explicit deletion leaves the idempotency key reserved with a NULL FK.
  PERFORM public.delete_coach_ai_nutrition_items_v1(v_user, ARRAY[v_deleted_food], DATE '2026-12-19');

  -- Replaying the exact same AI action after deletion must return no row and
  -- must not recreate the deleted food_log record.
  SELECT count(*) INTO v_rows
  FROM public.insert_coach_ai_food_idempotent_v2(
    v_user, v_conversation, 'stable-tool-key', 'Riz poulet', 'Déjeuner',
    550, 40, 65, 12, 4, 3, 500, 300, '{}'::jsonb
  );
  IF v_rows <> 0 OR EXISTS (SELECT 1 FROM public.food_log WHERE id = v_deleted_food) THEN
    RAISE EXCEPTION 'A deleted AI tool action was replayed and recreated a food row';
  END IF;

  -- A genuinely new action key in a later request must still append normally.
  SELECT id, inserted INTO v_new_id, v_inserted
  FROM public.insert_coach_ai_food_idempotent_v2(
    v_user, v_conversation, 'new-message-tool-key', 'Riz poulet', 'Déjeuner',
    550, 40, 65, 12, 4, 3, 500, 300, '{}'::jsonb
  );
  IF v_new_id IS NULL OR v_inserted IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'A new AI action key was incorrectly blocked';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.food_log WHERE id = v_new_id AND user_id = v_user) THEN
    RAISE EXCEPTION 'A new AI action did not append its canonical food row';
  END IF;
END;
$replay$;

RESET ROLE;

SELECT 'Nutrition day-delete migration integration test: PASS' AS result;

ROLLBACK;
