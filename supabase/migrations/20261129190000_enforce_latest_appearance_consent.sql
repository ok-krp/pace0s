-- Appearance sharing must follow the latest legal_consent row for each account.
-- Older policy-version rows are retained for audit and must never restore a withdrawn opt-in.

CREATE OR REPLACE FUNCTION pace_private.has_current_cloud_sync_consent(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT COALESCE((
    SELECT lc.opts -> 'sync_cloud' = 'true'::jsonb
    FROM public.legal_consent AS lc
    WHERE lc.user_id = p_user_id
    ORDER BY lc.updated_at DESC, lc.created_at DESC, lc.id DESC
    LIMIT 1
  ), false);
$function$;

REVOKE ALL ON FUNCTION pace_private.has_current_cloud_sync_consent(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.create_appearance_share_invite()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_token text;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'authentication_required' USING ERRCODE = '28000';
  END IF;

  -- Serialize invite creation with consent withdrawal and invite acceptance.
  PERFORM 1 FROM auth.users AS u WHERE u.id = v_user_id FOR UPDATE;

  IF NOT pace_private.has_current_cloud_sync_consent(v_user_id) THEN
    RAISE EXCEPTION 'cloud_sync_consent_required' USING ERRCODE = '42501';
  END IF;

  IF (
    SELECT count(*)
    FROM pace_private.appearance_shares AS s
    WHERE s.owner_user_id = v_user_id
      AND s.revoked_at IS NULL
  ) >= 10 THEN
    RAISE EXCEPTION 'appearance_share_limit_reached' USING ERRCODE = '54000';
  END IF;

  UPDATE pace_private.appearance_share_invites
  SET consumed_at = pg_catalog.now()
  WHERE owner_user_id = v_user_id
    AND consumed_at IS NULL;

  v_token := pg_catalog.encode(extensions.gen_random_bytes(32), 'hex');

  INSERT INTO pace_private.appearance_share_invites (
    token_hash, owner_user_id, expires_at
  )
  VALUES (
    extensions.digest(v_token, 'sha256'),
    v_user_id,
    pg_catalog.now() + interval '24 hours'
  );

  RETURN v_token;
END;
$function$;

CREATE OR REPLACE FUNCTION public.accept_appearance_share_invite(p_token text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_recipient_id uuid := auth.uid();
  v_invite pace_private.appearance_share_invites%ROWTYPE;
BEGIN
  IF v_recipient_id IS NULL THEN
    RAISE EXCEPTION 'authentication_required' USING ERRCODE = '28000';
  END IF;

  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_or_expired_appearance_invite' USING ERRCODE = '22023';
  END IF;

  -- Read the owner without locking the invitation, then lock both accounts in
  -- deterministic order. Consent changes and invite creation use the same
  -- account-row lock, so a concurrent opt-out cannot race a new active share.
  SELECT *
  INTO v_invite
  FROM pace_private.appearance_share_invites AS i
  WHERE i.token_hash = extensions.digest(p_token, 'sha256')
    AND i.consumed_at IS NULL
    AND i.expires_at > pg_catalog.now();

  IF NOT FOUND OR v_invite.owner_user_id = v_recipient_id THEN
    RAISE EXCEPTION 'invalid_or_expired_appearance_invite' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM auth.users AS u
  WHERE u.id IN (v_invite.owner_user_id, v_recipient_id)
  ORDER BY u.id
  FOR UPDATE;

  -- Revalidate and lock the one-time token after account locks are held.
  SELECT *
  INTO v_invite
  FROM pace_private.appearance_share_invites AS i
  WHERE i.token_hash = extensions.digest(p_token, 'sha256')
    AND i.consumed_at IS NULL
    AND i.expires_at > pg_catalog.now()
  FOR UPDATE;

  IF NOT FOUND OR v_invite.owner_user_id = v_recipient_id THEN
    RAISE EXCEPTION 'invalid_or_expired_appearance_invite' USING ERRCODE = '22023';
  END IF;

  IF NOT pace_private.has_current_cloud_sync_consent(v_recipient_id) THEN
    RAISE EXCEPTION 'cloud_sync_consent_required' USING ERRCODE = '42501';
  END IF;

  IF NOT pace_private.has_current_cloud_sync_consent(v_invite.owner_user_id) THEN
    RAISE EXCEPTION 'share_owner_cloud_sync_consent_missing' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pace_private.appearance_shares AS s
    WHERE s.owner_user_id = v_invite.owner_user_id
      AND s.recipient_user_id = v_recipient_id
      AND s.revoked_at IS NULL
  ) AND (
    SELECT count(*)
    FROM pace_private.appearance_shares AS s
    WHERE s.owner_user_id = v_invite.owner_user_id
      AND s.revoked_at IS NULL
  ) >= 10 THEN
    RAISE EXCEPTION 'appearance_share_limit_reached' USING ERRCODE = '54000';
  END IF;

  BEGIN
    INSERT INTO pace_private.appearance_shares (
      owner_user_id, recipient_user_id, revoked_at, revoked_by
    )
    VALUES (
      v_invite.owner_user_id, v_recipient_id, NULL, NULL
    )
    ON CONFLICT (owner_user_id, recipient_user_id)
    DO UPDATE SET revoked_at = NULL, revoked_by = NULL;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'recipient_already_follows_another_appearance_source'
        USING ERRCODE = '23505';
  END;

  UPDATE pace_private.appearance_share_invites
  SET consumed_at = pg_catalog.now()
  WHERE id = v_invite.id;

  RETURN v_invite.owner_user_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_shared_appearance()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_recipient_id uuid := auth.uid();
  v_owner_id uuid;
  v_theme jsonb;
  v_dark jsonb;
  v_wallpaper jsonb;
  v_theme_updated_at timestamptz;
  v_dark_updated_at timestamptz;
  v_wallpaper_updated_at timestamptz;
BEGIN
  IF v_recipient_id IS NULL THEN
    RAISE EXCEPTION 'authentication_required' USING ERRCODE = '28000';
  END IF;
  IF NOT pace_private.has_current_cloud_sync_consent(v_recipient_id) THEN
    RETURN NULL;
  END IF;

  SELECT s.owner_user_id INTO v_owner_id
  FROM pace_private.appearance_shares AS s
  WHERE s.recipient_user_id = v_recipient_id AND s.revoked_at IS NULL
  LIMIT 1;

  IF v_owner_id IS NULL
     OR NOT pace_private.has_current_cloud_sync_consent(v_owner_id) THEN
    RETURN NULL;
  END IF;

  SELECT us.value, us.updated_at INTO v_theme, v_theme_updated_at
  FROM public.user_state AS us
  WHERE us.user_id = v_owner_id
    AND us.key IN ('pace.visual-theme','pace.domain.visual-theme','lt.visual-theme','lt.domain.visual-theme')
  ORDER BY us.updated_at DESC,
    CASE us.key WHEN 'pace.visual-theme' THEN 0 WHEN 'pace.domain.visual-theme' THEN 1
      WHEN 'lt.visual-theme' THEN 2 ELSE 3 END
  LIMIT 1;

  SELECT us.value, us.updated_at INTO v_dark, v_dark_updated_at
  FROM public.user_state AS us
  WHERE us.user_id = v_owner_id
    AND us.key IN ('pace.dark','pace.domain.dark','lt.dark','lt.domain.dark')
  ORDER BY us.updated_at DESC,
    CASE us.key WHEN 'pace.dark' THEN 0 WHEN 'pace.domain.dark' THEN 1
      WHEN 'lt.dark' THEN 2 ELSE 3 END
  LIMIT 1;

  SELECT us.value, us.updated_at INTO v_wallpaper, v_wallpaper_updated_at
  FROM public.user_state AS us
  WHERE us.user_id = v_owner_id
    AND us.key IN ('pace.wallpaper','pace.domain.wallpaper','lt.wallpaper','lt.domain.wallpaper')
  ORDER BY us.updated_at DESC,
    CASE us.key WHEN 'pace.wallpaper' THEN 0 WHEN 'pace.domain.wallpaper' THEN 1
      WHEN 'lt.wallpaper' THEN 2 ELSE 3 END
  LIMIT 1;

  RETURN pg_catalog.jsonb_build_object(
    'ownerUserId', v_owner_id,
    'visualTheme', v_theme,
    'dark', v_dark,
    'wallpaper', v_wallpaper,
    'updatedAt', GREATEST(
      COALESCE(v_theme_updated_at, 'epoch'::timestamptz),
      COALESCE(v_dark_updated_at, 'epoch'::timestamptz),
      COALESCE(v_wallpaper_updated_at, 'epoch'::timestamptz)
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.pace_can_read_shared_wallpaper(
  p_object_name text, p_recipient_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_owner_text text;
  v_file_name text;
  v_owner_id uuid;
  v_wallpaper jsonb;
BEGIN
  IF p_object_name IS NULL OR p_recipient_id IS NULL
     OR auth.uid() IS DISTINCT FROM p_recipient_id THEN
    RETURN false;
  END IF;

  v_owner_text := pg_catalog.split_part(p_object_name, '/', 1);
  v_file_name := pg_catalog.split_part(p_object_name, '/', 2);
  IF v_owner_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR v_file_name !~ '^[A-Za-z0-9._-]+[.](jpg|png|webp)$'
     OR pg_catalog.split_part(p_object_name, '/', 3) <> '' THEN
    RETURN false;
  END IF;

  v_owner_id := v_owner_text::uuid;
  IF NOT pace_private.has_current_cloud_sync_consent(p_recipient_id)
     OR NOT pace_private.has_current_cloud_sync_consent(v_owner_id) THEN
    RETURN false;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pace_private.appearance_shares AS s
    WHERE s.owner_user_id = v_owner_id
      AND s.recipient_user_id = p_recipient_id
      AND s.revoked_at IS NULL
  ) THEN
    RETURN false;
  END IF;

  SELECT us.value INTO v_wallpaper
  FROM public.user_state AS us
  WHERE us.user_id = v_owner_id
    AND us.key IN ('pace.wallpaper','pace.domain.wallpaper','lt.wallpaper','lt.domain.wallpaper')
  ORDER BY us.updated_at DESC,
    CASE us.key WHEN 'pace.wallpaper' THEN 0 WHEN 'pace.domain.wallpaper' THEN 1
      WHEN 'lt.wallpaper' THEN 2 ELSE 3 END
  LIMIT 1;

  RETURN COALESCE(
    pg_catalog.jsonb_path_exists(
      v_wallpaper,
      '$.**.storagePath ? (@ == $path)'::jsonpath,
      pg_catalog.jsonb_build_object('path', pg_catalog.to_jsonb(p_object_name))
    ),
    false
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.pace_can_read_shared_wallpaper(text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pace_can_read_shared_wallpaper(text, uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION pace_private.broadcast_shared_appearance_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_key text := NEW.key;
  v_recipient_id uuid;
BEGIN
  IF v_key LIKE 'lt.%' THEN
    v_key := 'pace.' || pg_catalog.substr(v_key, 4);
  END IF;

  IF v_key NOT IN (
    'pace.visual-theme', 'pace.dark', 'pace.wallpaper',
    'pace.domain.visual-theme', 'pace.domain.dark', 'pace.domain.wallpaper'
  ) THEN
    RETURN NULL;
  END IF;

  IF NOT pace_private.has_current_cloud_sync_consent(NEW.user_id) THEN
    RETURN NULL;
  END IF;

  FOR v_recipient_id IN
    SELECT s.recipient_user_id
    FROM pace_private.appearance_shares AS s
    WHERE s.owner_user_id = NEW.user_id
      AND s.revoked_at IS NULL
      AND pace_private.has_current_cloud_sync_consent(s.recipient_user_id)
  LOOP
    PERFORM realtime.send(
      pg_catalog.jsonb_build_object(
        'owner_user_id', NEW.user_id,
        'key', v_key,
        'updated_at', NEW.updated_at,
        'operation', TG_OP
      ),
      'shared_appearance_changed',
      'pace-appearance-share:' || v_recipient_id::text,
      true
    );
  END LOOP;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION pace_private.broadcast_shared_appearance_event()
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION pace_private.broadcast_shared_appearance_consent_revocation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid := NEW.user_id;
  v_share record;
BEGIN
  -- Serialize with invite creation/acceptance before checking the newest row.
  PERFORM 1 FROM auth.users AS u WHERE u.id = v_user_id FOR UPDATE;

  -- INSERT is important: a new legal/policy version can record an opt-out
  -- while an older version still contains sync_cloud=true.
  IF NOT pace_private.has_current_cloud_sync_consent(v_user_id) THEN
    UPDATE pace_private.appearance_share_invites
    SET consumed_at = pg_catalog.now()
    WHERE owner_user_id = v_user_id
      AND consumed_at IS NULL;

    FOR v_share IN
      SELECT s.owner_user_id, s.recipient_user_id
      FROM pace_private.appearance_shares AS s
      WHERE s.revoked_at IS NULL
        AND (s.owner_user_id = v_user_id OR s.recipient_user_id = v_user_id)
      FOR UPDATE
    LOOP
      UPDATE pace_private.appearance_shares AS s
      SET revoked_at = pg_catalog.now(), revoked_by = v_user_id
      WHERE s.owner_user_id = v_share.owner_user_id
        AND s.recipient_user_id = v_share.recipient_user_id
        AND s.revoked_at IS NULL;

      PERFORM realtime.send(
        pg_catalog.jsonb_build_object(
          'owner_user_id', v_share.owner_user_id,
          'operation', 'consent_revoked'
        ),
        'shared_appearance_changed',
        'pace-appearance-share:' || v_share.recipient_user_id::text,
        true
      );
    END LOOP;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION pace_private.broadcast_shared_appearance_consent_revocation()
  FROM PUBLIC, anon, authenticated;

-- Permanently retire any pre-existing share or invite whose latest consent
-- is already disabled. Re-enabling consent must not revive these relationships.
UPDATE pace_private.appearance_share_invites AS i
SET consumed_at = pg_catalog.now()
WHERE i.consumed_at IS NULL
  AND NOT pace_private.has_current_cloud_sync_consent(i.owner_user_id);

UPDATE pace_private.appearance_shares AS s
SET revoked_at = pg_catalog.now(),
    revoked_by = CASE
      WHEN NOT pace_private.has_current_cloud_sync_consent(s.owner_user_id)
        THEN s.owner_user_id
      ELSE s.recipient_user_id
    END
WHERE s.revoked_at IS NULL
  AND (
    NOT pace_private.has_current_cloud_sync_consent(s.owner_user_id)
    OR NOT pace_private.has_current_cloud_sync_consent(s.recipient_user_id)
  );

DROP TRIGGER IF EXISTS pace_broadcast_shared_appearance_consent_revocation
  ON public.legal_consent;
CREATE TRIGGER pace_broadcast_shared_appearance_consent_revocation
AFTER INSERT OR UPDATE OF opts ON public.legal_consent
FOR EACH ROW
EXECUTE FUNCTION pace_private.broadcast_shared_appearance_consent_revocation();

-- The private recipient topic is useful only while the recipient's latest
-- persisted functional consent remains enabled.
DROP POLICY IF EXISTS pace_users_receive_shared_appearance_events
  ON realtime.messages;
CREATE POLICY pace_users_receive_shared_appearance_events
ON realtime.messages
FOR SELECT
TO authenticated
USING (
  extension = 'broadcast'
  AND realtime.topic() = 'pace-appearance-share:' || (SELECT auth.uid())::text
  AND EXISTS (
    SELECT 1
    FROM (
      SELECT opts
      FROM public.legal_consent
      WHERE user_id = (SELECT auth.uid())
      ORDER BY updated_at DESC, created_at DESC, id DESC
      LIMIT 1
    ) AS current_consent
    WHERE current_consent.opts -> 'sync_cloud' = 'true'::jsonb
  )
);

-- Function execute grants are intentionally unchanged for the existing public
-- RPCs; only the internal consent helper and trigger functions stay private.

-- Keep same-account sync authorization on the identical deterministic latest-row
-- ordering used by the server consent helper and both native/web clients.
DROP POLICY IF EXISTS pace_users_receive_own_sync_broadcasts
  ON realtime.messages;
CREATE POLICY pace_users_receive_own_sync_broadcasts
ON realtime.messages
FOR SELECT
TO authenticated
USING (
  realtime.messages.extension = 'broadcast'
  AND realtime.topic() = 'pace-user-state:' || (SELECT auth.uid())::text
  AND EXISTS (
    SELECT 1
    FROM (
      SELECT opts
      FROM public.legal_consent
      WHERE user_id = (SELECT auth.uid())
      ORDER BY updated_at DESC, created_at DESC, id DESC
      LIMIT 1
    ) AS current_consent
    WHERE current_consent.opts -> 'sync_cloud' = 'true'::jsonb
  )
);
