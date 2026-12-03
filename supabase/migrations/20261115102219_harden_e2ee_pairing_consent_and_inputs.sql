CREATE OR REPLACE FUNCTION public.create_pairing_session(p_initiator_device_id uuid, p_secret_hash text, p_challenge text, p_ephemeral_pub jsonb, p_expires_in_seconds integer DEFAULT 300)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  if p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64} or p_expires_in_seconds < 60 or p_expires_in_seconds > 600 then
    raise exception 'Invalid pairing expiration';
  end if;

  if jsonb_typeof(p_ephemeral_pub) <> 'object'
     or p_ephemeral_pub->>'kty' <> 'EC'
     or p_ephemeral_pub->>'crv' <> 'P-256'
     or coalesce(length(p_ephemeral_pub->>'x'), 0) <> 43
     or coalesce(length(p_ephemeral_pub->>'y'), 0) <> 43
     or coalesce(p_ephemeral_pub->>'x', '') !~ '^[A-Za-z0-9_-]{43}$'
     or coalesce(p_ephemeral_pub->>'y', '') !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid initiator ephemeral public key';
  end if;

  if not exists (
    select 1
    from public.health_e2ee_devices d
    where d.id = p_initiator_device_id
      and d.user_id = auth.uid()
      and d.revoked_at is null
      and d.algorithm = 'ECDH-P256'
  ) then
    raise exception 'Unauthorized device';
  end if;

  insert into public.health_e2ee_pairing_sessions (
    user_id,
    initiator_device_id,
    secret_hash,
    challenge,
    initiator_ephemeral_public_key,
    expires_at
  )
  values (
    auth.uid(),
    p_initiator_device_id,
    p_secret_hash,
    p_challenge,
    p_ephemeral_pub,
    now() + make_interval(secs => p_expires_in_seconds)
  )
  returning id into v_session_id;

  return v_session_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.join_pairing_session(p_session_id uuid, p_secret_plaintext text, p_recipient_device_id uuid, p_ephemeral_pub jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session public.health_e2ee_pairing_sessions%rowtype;
  v_attempt integer;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  if p_secret_plaintext is null
     or length(p_secret_plaintext) < 1
     or length(p_secret_plaintext) > 512 then
    raise exception 'Invalid session secret';
  end if;

  select *
  into v_session
  from public.health_e2ee_pairing_sessions
  where id = p_session_id
    and user_id = auth.uid()
  for update;

  if not found then
    raise exception 'Session not found';
  end if;

  if v_session.expires_at <= now() then
    raise exception 'Session expired';
  end if;

  if v_session.locked_until is not null and v_session.locked_until > now() then
    raise exception 'Session locked due to brute force protection';
  end if;

  if v_session.status <> 'pending' then
    raise exception 'Invalid state transition';
  end if;

  if encode(extensions.digest(convert_to(p_secret_plaintext, 'UTF8'), 'sha256'), 'hex')
       is distinct from v_session.secret_hash then
    v_attempt := v_session.attempt_count + 1;

    update public.health_e2ee_pairing_sessions
    set attempt_count = v_attempt,
        locked_until = case
          when v_attempt >= v_session.max_attempts then now() + interval '15 minutes'
          else null
        end,
        status = case
          when v_attempt >= v_session.max_attempts then 'locked'
          else status
        end,
        updated_at = now()
    where id = p_session_id;

    -- Do not raise here: an uncaught exception would roll back attempt_count.
    return;
  end if;

  if jsonb_typeof(p_ephemeral_pub) <> 'object'
     or p_ephemeral_pub->>'kty' <> 'EC'
     or p_ephemeral_pub->>'crv' <> 'P-256'
     or coalesce(length(p_ephemeral_pub->>'x'), 0) <> 43
     or coalesce(length(p_ephemeral_pub->>'y'), 0) <> 43
     or coalesce(p_ephemeral_pub->>'x', '') !~ '^[A-Za-z0-9_-]{43}$'
     or coalesce(p_ephemeral_pub->>'y', '') !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid recipient ephemeral public key';
  end if;

  if not exists (
    select 1
    from public.health_e2ee_devices d
    where d.id = p_recipient_device_id
      and d.user_id = auth.uid()
      and d.revoked_at is null
      and d.algorithm = 'ECDH-P256'
      and d.id <> v_session.initiator_device_id
  ) then
    raise exception 'Unauthorized recipient device';
  end if;

  update public.health_e2ee_pairing_sessions
  set status = 'joined',
      recipient_device_id = p_recipient_device_id,
      recipient_ephemeral_public_key = p_ephemeral_pub,
      updated_at = now()
  where id = p_session_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.confirm_pairing_session(p_session_id uuid, p_initiator_device_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session public.health_e2ee_pairing_sessions%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  select *
  into v_session
  from public.health_e2ee_pairing_sessions
  where id = p_session_id
    and user_id = auth.uid()
    and initiator_device_id = p_initiator_device_id
  for update;

  if not found or v_session.status <> 'joined' then
    raise exception 'Invalid session or state';
  end if;

  if v_session.expires_at <= now() then
    raise exception 'Session expired';
  end if;

  if (
    select count(*)
    from public.health_e2ee_devices d
    where d.id in (v_session.initiator_device_id, v_session.recipient_device_id)
      and d.user_id = auth.uid()
      and d.revoked_at is null
      and d.algorithm = 'ECDH-P256'
  ) <> 2 then
    raise exception 'Pairing devices must be active';
  end if;

  update public.health_e2ee_pairing_sessions
  set status = 'confirmed',
      confirmed_at = now(),
      updated_at = now()
  where id = p_session_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_pairing_envelope(p_session_id uuid, p_sender_device_id uuid, p_recipient_device_id uuid, p_envelope text, p_key_version integer, p_algorithm text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session public.health_e2ee_pairing_sessions%rowtype;
  v_current_version integer;
  v_envelope_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  select *
  into v_session
  from public.health_e2ee_pairing_sessions
  where id = p_session_id
    and user_id = auth.uid()
  for update;

  if not found or v_session.status <> 'confirmed' then
    raise exception 'Pairing session is not confirmed';
  end if;

  if v_session.expires_at <= now() then
    raise exception 'Session expired';
  end if;

  if v_session.initiator_device_id <> p_sender_device_id
     or v_session.recipient_device_id <> p_recipient_device_id then
    raise exception 'Pairing device mismatch';
  end if;

  select current_key_version
  into v_current_version
  from public.health_e2ee_key_versions
  where user_id = auth.uid();

  if coalesce(v_current_version, 1) <> p_key_version then
    raise exception 'Pairing key version is not current';
  end if;

  if p_envelope is null or length(p_envelope) < 1 or length(p_envelope) > 100000 then
    raise exception 'Invalid pairing envelope';
  end if;

  if p_key_version is null or p_key_version < 1 or p_key_version > 100 then
    raise exception 'Invalid pairing key version';
  end if;

  if p_algorithm is distinct from 'ECDH-P256/HKDF-SHA256/AES-256-KW' then
    raise exception 'Invalid pairing algorithm';
  end if;

  if (
    select count(*)
    from public.health_e2ee_devices d
    where d.id in (p_sender_device_id, p_recipient_device_id)
      and d.user_id = auth.uid()
      and d.revoked_at is null
      and d.algorithm = 'ECDH-P256'
  ) <> 2 then
    raise exception 'Pairing devices must be active';
  end if;

  insert into public.health_e2ee_key_envelopes (
    user_id, device_id, sender_device_id, envelope, nonce,
    algorithm, key_version, pairing_session_id
  )
  values (
    auth.uid(), p_recipient_device_id, p_sender_device_id, p_envelope, null,
    p_algorithm, p_key_version, p_session_id
  )
  returning id into v_envelope_id;

  return v_envelope_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.complete_pairing_session(p_session_id uuid, p_recipient_device_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session public.health_e2ee_pairing_sessions%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  select *
  into v_session
  from public.health_e2ee_pairing_sessions
  where id = p_session_id
    and user_id = auth.uid()
    and recipient_device_id = p_recipient_device_id
  for update;

  if not found or v_session.status <> 'confirmed' then
    raise exception 'Invalid session or state';
  end if;

  if v_session.expires_at <= now() then
    raise exception 'Session expired';
  end if;

  update public.health_e2ee_pairing_sessions
  set status = 'completed',
      completed_at = now(),
      updated_at = now(),
      secret_hash = encode(extensions.digest(extensions.gen_random_bytes(32), 'sha256'), 'hex')
  where id = p_session_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_pairing_session(p_session_id uuid)
 RETURNS TABLE(id uuid, initiator_device_id uuid, recipient_device_id uuid, protocol_version text, status text, challenge text, initiator_ephemeral_public_key jsonb, recipient_ephemeral_public_key jsonb, expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if not public.has_current_health_e2ee_consent() then raise exception 'Health E2EE cloud-sync consent is required'; end if;
  return query
  select s.id,s.initiator_device_id,s.recipient_device_id,s.protocol_version,s.status,s.challenge,
         s.initiator_ephemeral_public_key,s.recipient_ephemeral_public_key,s.expires_at
  from public.health_e2ee_pairing_sessions s
  where s.id=p_session_id and s.user_id=auth.uid() and s.status in ('pending','joined','confirmed');
end;
$function$;
 then
    raise exception 'Invalid pairing secret hash';
  end if;

  if p_challenge is null or length(p_challenge) < 1 or length(p_challenge) > 256 then
    raise exception 'Invalid pairing challenge';
  end if;

  if p_expires_in_seconds is null or p_expires_in_seconds < 60 or p_expires_in_seconds > 600 then
    raise exception 'Invalid pairing expiration';
  end if;

  if jsonb_typeof(p_ephemeral_pub) <> 'object'
     or p_ephemeral_pub->>'kty' <> 'EC'
     or p_ephemeral_pub->>'crv' <> 'P-256'
     or coalesce(length(p_ephemeral_pub->>'x'), 0) <> 43
     or coalesce(length(p_ephemeral_pub->>'y'), 0) <> 43
     or coalesce(p_ephemeral_pub->>'x', '') !~ '^[A-Za-z0-9_-]{43}$'
     or coalesce(p_ephemeral_pub->>'y', '') !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid initiator ephemeral public key';
  end if;

  if not exists (
    select 1
    from public.health_e2ee_devices d
    where d.id = p_initiator_device_id
      and d.user_id = auth.uid()
      and d.revoked_at is null
      and d.algorithm = 'ECDH-P256'
  ) then
    raise exception 'Unauthorized device';
  end if;

  insert into public.health_e2ee_pairing_sessions (
    user_id,
    initiator_device_id,
    secret_hash,
    challenge,
    initiator_ephemeral_public_key,
    expires_at
  )
  values (
    auth.uid(),
    p_initiator_device_id,
    p_secret_hash,
    p_challenge,
    p_ephemeral_pub,
    now() + make_interval(secs => p_expires_in_seconds)
  )
  returning id into v_session_id;

  return v_session_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.join_pairing_session(p_session_id uuid, p_secret_plaintext text, p_recipient_device_id uuid, p_ephemeral_pub jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session public.health_e2ee_pairing_sessions%rowtype;
  v_attempt integer;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  if p_secret_plaintext is null
     or length(p_secret_plaintext) < 1
     or length(p_secret_plaintext) > 512 then
    raise exception 'Invalid session secret';
  end if;

  select *
  into v_session
  from public.health_e2ee_pairing_sessions
  where id = p_session_id
    and user_id = auth.uid()
  for update;

  if not found then
    raise exception 'Session not found';
  end if;

  if v_session.expires_at <= now() then
    raise exception 'Session expired';
  end if;

  if v_session.locked_until is not null and v_session.locked_until > now() then
    raise exception 'Session locked due to brute force protection';
  end if;

  if v_session.status <> 'pending' then
    raise exception 'Invalid state transition';
  end if;

  if encode(extensions.digest(convert_to(p_secret_plaintext, 'UTF8'), 'sha256'), 'hex')
       is distinct from v_session.secret_hash then
    v_attempt := v_session.attempt_count + 1;

    update public.health_e2ee_pairing_sessions
    set attempt_count = v_attempt,
        locked_until = case
          when v_attempt >= v_session.max_attempts then now() + interval '15 minutes'
          else null
        end,
        status = case
          when v_attempt >= v_session.max_attempts then 'locked'
          else status
        end,
        updated_at = now()
    where id = p_session_id;

    -- Do not raise here: an uncaught exception would roll back attempt_count.
    return;
  end if;

  if jsonb_typeof(p_ephemeral_pub) <> 'object'
     or p_ephemeral_pub->>'kty' <> 'EC'
     or p_ephemeral_pub->>'crv' <> 'P-256'
     or coalesce(length(p_ephemeral_pub->>'x'), 0) <> 43
     or coalesce(length(p_ephemeral_pub->>'y'), 0) <> 43
     or coalesce(p_ephemeral_pub->>'x', '') !~ '^[A-Za-z0-9_-]{43}$'
     or coalesce(p_ephemeral_pub->>'y', '') !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid recipient ephemeral public key';
  end if;

  if not exists (
    select 1
    from public.health_e2ee_devices d
    where d.id = p_recipient_device_id
      and d.user_id = auth.uid()
      and d.revoked_at is null
      and d.algorithm = 'ECDH-P256'
      and d.id <> v_session.initiator_device_id
  ) then
    raise exception 'Unauthorized recipient device';
  end if;

  update public.health_e2ee_pairing_sessions
  set status = 'joined',
      recipient_device_id = p_recipient_device_id,
      recipient_ephemeral_public_key = p_ephemeral_pub,
      updated_at = now()
  where id = p_session_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.confirm_pairing_session(p_session_id uuid, p_initiator_device_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session public.health_e2ee_pairing_sessions%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  select *
  into v_session
  from public.health_e2ee_pairing_sessions
  where id = p_session_id
    and user_id = auth.uid()
    and initiator_device_id = p_initiator_device_id
  for update;

  if not found or v_session.status <> 'joined' then
    raise exception 'Invalid session or state';
  end if;

  if v_session.expires_at <= now() then
    raise exception 'Session expired';
  end if;

  if (
    select count(*)
    from public.health_e2ee_devices d
    where d.id in (v_session.initiator_device_id, v_session.recipient_device_id)
      and d.user_id = auth.uid()
      and d.revoked_at is null
      and d.algorithm = 'ECDH-P256'
  ) <> 2 then
    raise exception 'Pairing devices must be active';
  end if;

  update public.health_e2ee_pairing_sessions
  set status = 'confirmed',
      confirmed_at = now(),
      updated_at = now()
  where id = p_session_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_pairing_envelope(p_session_id uuid, p_sender_device_id uuid, p_recipient_device_id uuid, p_envelope text, p_key_version integer, p_algorithm text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session public.health_e2ee_pairing_sessions%rowtype;
  v_current_version integer;
  v_envelope_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  select *
  into v_session
  from public.health_e2ee_pairing_sessions
  where id = p_session_id
    and user_id = auth.uid()
  for update;

  if not found or v_session.status <> 'confirmed' then
    raise exception 'Pairing session is not confirmed';
  end if;

  if v_session.expires_at <= now() then
    raise exception 'Session expired';
  end if;

  if v_session.initiator_device_id <> p_sender_device_id
     or v_session.recipient_device_id <> p_recipient_device_id then
    raise exception 'Pairing device mismatch';
  end if;

  select current_key_version
  into v_current_version
  from public.health_e2ee_key_versions
  where user_id = auth.uid();

  if coalesce(v_current_version, 1) <> p_key_version then
    raise exception 'Pairing key version is not current';
  end if;

  if p_algorithm <> 'ECDH-P256/HKDF-SHA256/AES-256-KW' then
    raise exception 'Invalid pairing algorithm';
  end if;

  if (
    select count(*)
    from public.health_e2ee_devices d
    where d.id in (p_sender_device_id, p_recipient_device_id)
      and d.user_id = auth.uid()
      and d.revoked_at is null
      and d.algorithm = 'ECDH-P256'
  ) <> 2 then
    raise exception 'Pairing devices must be active';
  end if;

  insert into public.health_e2ee_key_envelopes (
    user_id, device_id, sender_device_id, envelope, nonce,
    algorithm, key_version, pairing_session_id
  )
  values (
    auth.uid(), p_recipient_device_id, p_sender_device_id, p_envelope, null,
    p_algorithm, p_key_version, p_session_id
  )
  returning id into v_envelope_id;

  return v_envelope_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.complete_pairing_session(p_session_id uuid, p_recipient_device_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_session public.health_e2ee_pairing_sessions%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE cloud-sync consent is required';
  end if;

  select *
  into v_session
  from public.health_e2ee_pairing_sessions
  where id = p_session_id
    and user_id = auth.uid()
    and recipient_device_id = p_recipient_device_id
  for update;

  if not found or v_session.status <> 'confirmed' then
    raise exception 'Invalid session or state';
  end if;

  if v_session.expires_at <= now() then
    raise exception 'Session expired';
  end if;

  update public.health_e2ee_pairing_sessions
  set status = 'completed',
      completed_at = now(),
      updated_at = now(),
      secret_hash = encode(extensions.digest(extensions.gen_random_bytes(32), 'sha256'), 'hex')
  where id = p_session_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_pairing_session(p_session_id uuid)
 RETURNS TABLE(id uuid, initiator_device_id uuid, recipient_device_id uuid, protocol_version text, status text, challenge text, initiator_ephemeral_public_key jsonb, recipient_ephemeral_public_key jsonb, expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if not public.has_current_health_e2ee_consent() then raise exception 'Health E2EE cloud-sync consent is required'; end if;
  return query
  select s.id,s.initiator_device_id,s.recipient_device_id,s.protocol_version,s.status,s.challenge,
         s.initiator_ephemeral_public_key,s.recipient_ephemeral_public_key,s.expires_at
  from public.health_e2ee_pairing_sessions s
  where s.id=p_session_id and s.user_id=auth.uid() and s.status in ('pending','joined','confirmed');
end;
$function$;
