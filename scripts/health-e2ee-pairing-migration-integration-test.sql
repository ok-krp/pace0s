\set ON_ERROR_STOP on

-- Disposable PostgreSQL integration test. This fixture never connects to Supabase.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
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

CREATE TABLE auth.users (id uuid PRIMARY KEY);

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION public.has_current_health_e2ee_consent()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$ SELECT true $$;

CREATE TABLE public.health_e2ee_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_name text NOT NULL DEFAULT 'Pace test device',
  public_key jsonb NOT NULL,
  algorithm text NOT NULL DEFAULT 'ECDH-P256',
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE public.health_e2ee_pairing_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  initiator_device_id uuid NOT NULL REFERENCES public.health_e2ee_devices(id) ON DELETE CASCADE,
  recipient_device_id uuid REFERENCES public.health_e2ee_devices(id) ON DELETE CASCADE,
  protocol_version text NOT NULL DEFAULT 'pace-health-pairing-v1',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','joined','confirmed','completed','rejected','expired','locked')),
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  challenge text NOT NULL,
  initiator_ephemeral_public_key jsonb NOT NULL,
  recipient_ephemeral_public_key jsonb,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  locked_until timestamptz,
  expires_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  completed_at timestamptz,
  rejected_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX health_e2ee_pairing_sessions_active_initiator_uidx
  ON public.health_e2ee_pairing_sessions(initiator_device_id)
  WHERE status IN ('pending','joined','confirmed');

CREATE TABLE public.health_e2ee_key_envelopes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES public.health_e2ee_devices(id) ON DELETE CASCADE,
  sender_device_id uuid REFERENCES public.health_e2ee_devices(id) ON DELETE SET NULL,
  envelope text NOT NULL,
  nonce text NOT NULL,
  algorithm text NOT NULL DEFAULT 'ECDH-P256/AES-256-GCM',
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version > 0),
  pairing_session_id uuid REFERENCES public.health_e2ee_pairing_sessions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.health_e2ee_key_versions (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  current_key_version integer NOT NULL DEFAULT 1
);

-- Reproduce the function signatures already installed on PaceOS Preview.
-- CREATE OR REPLACE must work against these existing return types.
CREATE OR REPLACE FUNCTION public.create_pairing_session(
  p_initiator_device_id uuid,
  p_secret_hash text,
  p_challenge text,
  p_ephemeral_pub jsonb,
  p_expires_in_seconds integer DEFAULT 300
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $baseline$ BEGIN RETURN NULL; END $baseline$;

CREATE OR REPLACE FUNCTION public.join_pairing_session(
  p_session_id uuid,
  p_secret_plaintext text,
  p_recipient_device_id uuid,
  p_ephemeral_pub jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $baseline$ BEGIN RETURN false; END $baseline$;

CREATE OR REPLACE FUNCTION public.get_pairing_session(p_session_id uuid)
RETURNS TABLE (
  id uuid,
  initiator_device_id uuid,
  recipient_device_id uuid,
  protocol_version text,
  status text,
  challenge text,
  initiator_ephemeral_public_key jsonb,
  recipient_ephemeral_public_key jsonb,
  expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $baseline$ BEGIN RETURN; END $baseline$;

CREATE OR REPLACE FUNCTION public.confirm_pairing_session(
  p_session_id uuid,
  p_initiator_device_id uuid
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $baseline$ BEGIN RETURN; END $baseline$;

CREATE OR REPLACE FUNCTION public.create_pairing_envelope(
  p_session_id uuid,
  p_sender_device_id uuid,
  p_recipient_device_id uuid,
  p_envelope text,
  p_key_version integer,
  p_algorithm text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $baseline$ BEGIN RETURN NULL; END $baseline$;

CREATE OR REPLACE FUNCTION public.complete_pairing_session(
  p_session_id uuid,
  p_recipient_device_id uuid
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $baseline$ BEGIN RETURN; END $baseline$;

-- Apply the exact migrations committed for this PR against those live signatures.
\ir ../supabase/migrations/20261218130000_allow_health_e2ee_key_wrap_without_nonce.sql
\ir ../supabase/migrations/20261218130500_harden_health_e2ee_pairing_expiry_state.sql

DO $verify$
DECLARE
  v_user uuid := '00000000-0000-4000-8000-000000000001';
  v_sender uuid := '10000000-0000-4000-8000-000000000001';
  v_recipient uuid := '20000000-0000-4000-8000-000000000001';
  v_session uuid;
  v_next_session uuid;
  v_expired_join uuid;
  v_expired_confirm uuid;
  v_expired_envelope uuid;
  v_expired_complete uuid;
  v_valid_session uuid;
  v_envelope_id uuid;
  v_envelope_json text := '{"version":1,"health_master_key":{"wrapped_key":"abcdefghijklmnop","key_version":1},"dedupe_root_key":{"wrapped_key":"abcdefghijklmnop"}}';
  v_secret text := repeat('S', 43);
  v_wrong_secret text := repeat('X', 43);
  v_hash text := pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(repeat('S', 43), 'UTF8'), 'sha256'),
    'hex'
  );
  v_public_key jsonb := jsonb_build_object(
    'kty', 'EC',
    'crv', 'P-256',
    'x', repeat('A', 43),
    'y', repeat('B', 43)
  );
  v_joined boolean;
  v_status text;
  v_attempts integer;
  v_locked_until timestamptz;
  v_rows integer;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_user);
  INSERT INTO public.health_e2ee_devices(id, user_id, public_key)
  VALUES
    (v_sender, v_user, v_public_key),
    (v_recipient, v_user, v_public_key);
  INSERT INTO public.health_e2ee_key_versions(user_id, current_key_version)
  VALUES (v_user, 1);

  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_user::text, true);

  -- AES-KW does not use a nonce; the legacy AES-GCM algorithm still must.
  INSERT INTO public.health_e2ee_key_envelopes(
    user_id, device_id, sender_device_id, envelope, nonce, algorithm, key_version
  ) VALUES (
    v_user, v_recipient, v_sender, 'wrapped-key', NULL,
    'ECDH-P256/HKDF-SHA256/AES-256-KW', 1
  );

  BEGIN
    INSERT INTO public.health_e2ee_key_envelopes(
      user_id, device_id, sender_device_id, envelope, nonce, algorithm, key_version
    ) VALUES (
      v_user, v_recipient, v_sender, 'legacy-gcm-envelope', NULL,
      'ECDH-P256/AES-256-GCM', 1
    );
    RAISE EXCEPTION 'AES-GCM envelope without nonce unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  INSERT INTO public.health_e2ee_key_envelopes(
    user_id, device_id, sender_device_id, envelope, nonce, algorithm, key_version
  ) VALUES (
    v_user, v_recipient, v_sender, 'legacy-gcm-envelope', 'nonce-bytes',
    'ECDH-P256/AES-256-GCM', 1
  );

  -- Create a valid active session.
  v_session := public.create_pairing_session(
    v_sender, v_hash, repeat('C', 43), v_public_key, 300
  );
  IF NOT EXISTS (
    SELECT 1
    FROM public.health_e2ee_pairing_sessions
    WHERE id = v_session
      AND protocol_version = 'pace-health-pairing-v2'
  ) THEN
    RAISE EXCEPTION 'New pairing sessions must use protocol v2';
  END IF;

  -- A second active session for the same initiator remains forbidden.
  BEGIN
    PERFORM public.create_pairing_session(
      v_sender, v_hash, repeat('D', 43), v_public_key, 300
    );
    RAISE EXCEPTION 'Duplicate active initiator session unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- Expire the original row, then creation must release the partial unique index.
  UPDATE public.health_e2ee_pairing_sessions
  SET expires_at = now() - interval '1 second'
  WHERE id = v_session;

  v_next_session := public.create_pairing_session(
    v_sender, v_hash, repeat('E', 43), v_public_key, 300
  );

  SELECT status INTO v_status
  FROM public.health_e2ee_pairing_sessions WHERE id = v_session;
  IF v_status <> 'expired' THEN
    RAISE EXCEPTION 'Timed-out active session was not marked expired: %', v_status;
  END IF;

  -- Invalid secrets return false and persist the attempt counter.
  FOR i IN 1..5 LOOP
    v_joined := public.join_pairing_session(
      v_next_session, v_wrong_secret, v_recipient, v_public_key
    );
    IF v_joined IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'Invalid pairing secret must return false';
    END IF;
  END LOOP;

  SELECT status, attempt_count, locked_until
  INTO v_status, v_attempts, v_locked_until
  FROM public.health_e2ee_pairing_sessions WHERE id = v_next_session;

  IF v_status <> 'locked' OR v_attempts <> 5 OR v_locked_until <= now() THEN
    RAISE EXCEPTION 'Brute-force lock state was not persisted (status %, attempts %, locked_until %)',
      v_status, v_attempts, v_locked_until;
  END IF;

  -- An expired join returns false and commits the expired status (no rollback).
  v_expired_join := public.create_pairing_session(
    v_sender, v_hash, repeat('F', 43), v_public_key, 300
  );
  UPDATE public.health_e2ee_pairing_sessions
  SET expires_at = now() - interval '1 second'
  WHERE id = v_expired_join;

  v_joined := public.join_pairing_session(
    v_expired_join, v_secret, v_recipient, v_public_key
  );
  IF v_joined IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Expired pairing join must return false';
  END IF;

  SELECT status INTO v_status
  FROM public.health_e2ee_pairing_sessions WHERE id = v_expired_join;
  IF v_status <> 'expired' THEN
    RAISE EXCEPTION 'Expired join state was rolled back: %', v_status;
  END IF;

  -- Reading a timed-out session must mark it expired and return no active row.
  v_session := public.create_pairing_session(
    v_sender, v_hash, repeat('G', 43), v_public_key, 300
  );
  UPDATE public.health_e2ee_pairing_sessions
  SET expires_at = now() - interval '1 second'
  WHERE id = v_session;

  SELECT count(*) INTO v_rows
  FROM public.get_pairing_session(v_session);
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'Expired pairing session must not be returned as active';
  END IF;

  SELECT status INTO v_status
  FROM public.health_e2ee_pairing_sessions WHERE id = v_session;
  IF v_status <> 'expired' THEN
    RAISE EXCEPTION 'Expired session read did not persist its terminal state';
  END IF;

  -- Expired confirmation must persist expiry instead of rolling it back.
  v_expired_confirm := public.create_pairing_session(
    v_sender, v_hash, repeat('H', 43), v_public_key, 300
  );
  UPDATE public.health_e2ee_pairing_sessions
  SET status = 'joined',
      recipient_device_id = v_recipient,
      recipient_ephemeral_public_key = v_public_key,
      expires_at = now() - interval '1 second'
  WHERE id = v_expired_confirm;
  PERFORM public.confirm_pairing_session(v_expired_confirm, v_sender);
  SELECT status INTO v_status
  FROM public.health_e2ee_pairing_sessions WHERE id = v_expired_confirm;
  IF v_status <> 'expired' THEN
    RAISE EXCEPTION 'Expired confirmation did not persist the expired state';
  END IF;

  -- Expired envelope creation must return NULL after committing expiry.
  v_expired_envelope := public.create_pairing_session(
    v_sender, v_hash, repeat('I', 43), v_public_key, 300
  );
  UPDATE public.health_e2ee_pairing_sessions
  SET status = 'confirmed',
      recipient_device_id = v_recipient,
      recipient_ephemeral_public_key = v_public_key,
      expires_at = now() - interval '1 second'
  WHERE id = v_expired_envelope;
  v_envelope_id := public.create_pairing_envelope(
    v_expired_envelope,
    v_sender,
    v_recipient,
    v_envelope_json,
    1,
    'ECDH-P256/HKDF-SHA256/AES-256-KW'
  );
  IF v_envelope_id IS NOT NULL THEN
    RAISE EXCEPTION 'Expired envelope creation must return NULL';
  END IF;
  SELECT status INTO v_status
  FROM public.health_e2ee_pairing_sessions WHERE id = v_expired_envelope;
  IF v_status <> 'expired' THEN
    RAISE EXCEPTION 'Expired envelope write did not persist the expired state';
  END IF;
  SELECT count(*) INTO v_rows
  FROM public.health_e2ee_key_envelopes
  WHERE pairing_session_id = v_expired_envelope;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'Expired envelope write must not insert key material';
  END IF;

  -- Expired completion must persist expiry rather than roll it back.
  v_expired_complete := public.create_pairing_session(
    v_sender, v_hash, repeat('J', 43), v_public_key, 300
  );
  UPDATE public.health_e2ee_pairing_sessions
  SET status = 'confirmed',
      recipient_device_id = v_recipient,
      recipient_ephemeral_public_key = v_public_key,
      expires_at = now() - interval '1 second'
  WHERE id = v_expired_complete;
  PERFORM public.complete_pairing_session(v_expired_complete, v_recipient);
  SELECT status INTO v_status
  FROM public.health_e2ee_pairing_sessions WHERE id = v_expired_complete;
  IF v_status <> 'expired' THEN
    RAISE EXCEPTION 'Expired completion did not persist the expired state';
  END IF;

  -- Full successful SQL contract: create, join, compare/confirm, envelope, complete.
  v_valid_session := public.create_pairing_session(
    v_sender, v_hash, repeat('K', 43), v_public_key, 300
  );
  v_joined := public.join_pairing_session(
    v_valid_session, v_secret, v_recipient, v_public_key
  );
  IF v_joined IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Valid pairing secret must successfully join the session';
  END IF;

  PERFORM public.confirm_pairing_session(v_valid_session, v_sender);
  SELECT status INTO v_status
  FROM public.health_e2ee_pairing_sessions WHERE id = v_valid_session;
  IF v_status <> 'confirmed' THEN
    RAISE EXCEPTION 'Valid pairing session did not reach confirmed state';
  END IF;

  v_envelope_id := public.create_pairing_envelope(
    v_valid_session,
    v_sender,
    v_recipient,
    v_envelope_json,
    1,
    'ECDH-P256/HKDF-SHA256/AES-256-KW'
  );
  IF v_envelope_id IS NULL THEN
    RAISE EXCEPTION 'Valid pairing envelope was not persisted';
  END IF;

  PERFORM public.complete_pairing_session(v_valid_session, v_recipient);
  SELECT status INTO v_status
  FROM public.health_e2ee_pairing_sessions WHERE id = v_valid_session;
  IF v_status <> 'completed' THEN
    RAISE EXCEPTION 'Valid pairing session did not reach completed state';
  END IF;
  SELECT count(*) INTO v_rows
  FROM public.health_e2ee_key_envelopes
  WHERE id = v_envelope_id
    AND pairing_session_id = v_valid_session
    AND nonce IS NULL
    AND algorithm = 'ECDH-P256/HKDF-SHA256/AES-256-KW';
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'Valid AES-KW pairing envelope was not stored without a nonce';
  END IF;
END;
$verify$;

SELECT 'health E2EE pairing migrations integration test: PASS' AS result;
