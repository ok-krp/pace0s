-- Canonical source of the Health E2EE consent and payload boundary
-- already applied to the Preview Clean project at version 20261209204629.
-- SECURITY DEFINER functions explicitly enforce auth and current Health consent
-- because they bypass the table-level RLS policies.
CREATE OR REPLACE FUNCTION public.has_current_health_e2ee_consent()
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select
    exists (
      select 1 from public.consent_records c
      where c.user_id = (select auth.uid())
        and c.consent_type = 'health_data'
        and c.granted = true
        and c.created_at = (select max(c2.created_at) from public.consent_records c2 where c2.user_id = (select auth.uid()) and c2.consent_type = 'health_data')
    )
    and exists (
      select 1 from public.consent_records c
      where c.user_id = (select auth.uid())
        and c.consent_type = 'health_cloud_sync'
        and c.granted = true
        and c.created_at = (select max(c2.created_at) from public.consent_records c2 where c2.user_id = (select auth.uid()) and c2.consent_type = 'health_cloud_sync')
    );
$function$;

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
    raise exception 'Health E2EE consent required' using errcode = '42501';
  end if;

  if p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid pairing secret hash';
  end if;

  if p_challenge is null or p_challenge !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid pairing challenge';
  end if;

  if p_expires_in_seconds is null or p_expires_in_seconds < 60 or p_expires_in_seconds > 600 then
    raise exception 'Invalid pairing expiration';
  end if;

  if p_ephemeral_pub is null
     or jsonb_typeof(p_ephemeral_pub) <> 'object'
     or p_ephemeral_pub->>'kty' is distinct from 'EC'
     or p_ephemeral_pub->>'crv' is distinct from 'P-256'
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
 RETURNS boolean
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
    raise exception 'Health E2EE consent required' using errcode = '42501';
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
    update public.health_e2ee_pairing_sessions
    set status = 'expired', updated_at = now()
    where id = p_session_id
      and status not in ('completed','rejected');
    raise exception 'Session expired';
  end if;

  if v_session.locked_until is not null and v_session.locked_until > now() then
    raise exception 'Session locked due to brute force protection';
  end if;

  if v_session.status <> 'pending' then
    raise exception 'Invalid state transition';
  end if;

  if p_secret_plaintext is null
     or p_secret_plaintext !~ '^[A-Za-z0-9_-]{43}$'
     or pg_catalog.encode(
       extensions.digest(pg_catalog.convert_to(p_secret_plaintext, 'UTF8'), 'sha256'),
       'hex'
     ) is distinct from v_session.secret_hash then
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

    return false;
  end if;

  if p_ephemeral_pub is null
     or jsonb_typeof(p_ephemeral_pub) <> 'object'
     or p_ephemeral_pub->>'kty' is distinct from 'EC'
     or p_ephemeral_pub->>'crv' is distinct from 'P-256'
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

  return true;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_pairing_session(p_session_id uuid)
 RETURNS TABLE(id uuid, initiator_device_id uuid, recipient_device_id uuid, protocol_version text, status text, challenge text, initiator_ephemeral_public_key jsonb, recipient_ephemeral_public_key jsonb, expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE consent required' using errcode = '42501';
  end if;

  return query
  select
    s.id,
    s.initiator_device_id,
    s.recipient_device_id,
    s.protocol_version,
    s.status,
    s.challenge,
    s.initiator_ephemeral_public_key,
    s.recipient_ephemeral_public_key,
    s.expires_at
  from public.health_e2ee_pairing_sessions s
  where s.id = p_session_id
    and s.user_id = auth.uid()
    and s.status in ('pending','joined','confirmed');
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
    raise exception 'Health E2EE consent required' using errcode = '42501';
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
    update public.health_e2ee_pairing_sessions
    set status = 'expired', updated_at = now()
    where id = p_session_id;
    raise exception 'Session expired';
  end if;

  if (
    (select count(*)
     from public.health_e2ee_devices d
     where d.id in (v_session.initiator_device_id, v_session.recipient_device_id)
       and d.user_id = auth.uid()
       and d.revoked_at is null
       and d.algorithm = 'ECDH-P256') <> 2
  ) then
    raise exception 'Pairing devices must be active';
  end if;

  update public.health_e2ee_pairing_sessions
  set status = 'confirmed',
      confirmed_at = now(),
      updated_at = now()
  where id = p_session_id;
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
    raise exception 'Health E2EE consent required' using errcode = '42501';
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
    update public.health_e2ee_pairing_sessions
    set status = 'expired', updated_at = now()
    where id = p_session_id;
    raise exception 'Session expired';
  end if;

  update public.health_e2ee_pairing_sessions
  set status = 'completed',
      completed_at = now(),
      updated_at = now(),
      secret_hash = pg_catalog.encode(
        extensions.digest(extensions.gen_random_bytes(32), 'sha256'),
        'hex'
      )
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
  v_envelope_bundle jsonb;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE consent required' using errcode = '42501';
  end if;
  
  if p_envelope is null or pg_catalog.length(p_envelope) < 1 or pg_catalog.length(p_envelope) > 100000 then
    raise exception 'Invalid pairing envelope size' using errcode = '22023';
  end if;
  if p_key_version is null or p_key_version < 1 or p_key_version > 100 then
    raise exception 'Invalid pairing key version' using errcode = '22023';
  end if;
  begin
    v_envelope_bundle := p_envelope::jsonb;
  exception when others then
    raise exception 'Invalid pairing envelope JSON' using errcode = '22023';
  end;
  if pg_catalog.jsonb_typeof(v_envelope_bundle) is distinct from 'object'
     or (v_envelope_bundle->>'version') is distinct from '1'
     or pg_catalog.jsonb_typeof(v_envelope_bundle->'health_master_key') is distinct from 'object'
     or pg_catalog.jsonb_typeof(v_envelope_bundle->'dedupe_root_key') is distinct from 'object'
     or pg_catalog.length(coalesce(v_envelope_bundle #>> '{health_master_key,wrapped_key}', '')) < 16
     or pg_catalog.length(coalesce(v_envelope_bundle #>> '{health_master_key,wrapped_key}', '')) > 512
     or pg_catalog.length(coalesce(v_envelope_bundle #>> '{dedupe_root_key,wrapped_key}', '')) < 16
     or pg_catalog.length(coalesce(v_envelope_bundle #>> '{dedupe_root_key,wrapped_key}', '')) > 512
     or (v_envelope_bundle #>> '{health_master_key,key_version}') is distinct from p_key_version::text then
    raise exception 'Invalid pairing key bundle' using errcode = '22023';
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
    update public.health_e2ee_pairing_sessions
    set status = 'expired', updated_at = now()
    where id = p_session_id;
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
    user_id,
    device_id,
    sender_device_id,
    envelope,
    nonce,
    algorithm,
    key_version,
    pairing_session_id
  )
  values (
    auth.uid(),
    p_recipient_device_id,
    p_sender_device_id,
    p_envelope,
    null,
    p_algorithm,
    p_key_version,
    p_session_id
  )
  returning id into v_envelope_id;

  return v_envelope_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.migrate_health_legacy_chunk(p_records jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  inserted_count integer := 0;
  record jsonb;
  legacy_id uuid;
  dedupe_hash_value text;
  ciphertext_value text;
  nonce_value text;
  key_version_value integer;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE consent required' using errcode = '42501';
  end if;
  if jsonb_typeof(p_records) is distinct from 'array' then raise exception 'Invalid migration payload'; end if;
  if pg_catalog.octet_length(p_records::text) > 8000000 then raise exception 'Migration payload too large'; end if;
  if jsonb_array_length(p_records) > 100 then raise exception 'Migration chunk too large'; end if;

  for record in select value from jsonb_array_elements(p_records) loop
    if pg_catalog.jsonb_typeof(record) is distinct from 'object' then
      raise exception 'Invalid migration record' using errcode = '22023';
    end if;
    legacy_id := (record->>'legacy_id')::uuid;
    dedupe_hash_value := record->>'dedupe_hash';
    ciphertext_value := record->>'ciphertext';
    nonce_value := record->>'nonce';
    key_version_value := (record->>'key_version')::integer;
    if dedupe_hash_value is null or dedupe_hash_value !~ '^[0-9a-f]{64}$' then
      raise exception 'Invalid dedupe hash';
    end if;
    if ciphertext_value is null or pg_catalog.length(ciphertext_value) < 1 or pg_catalog.length(ciphertext_value) > 2000000 then
      raise exception 'Invalid encrypted sample payload' using errcode = '22023';
    end if;
    if nonce_value is null or pg_catalog.length(nonce_value) < 16 or pg_catalog.length(nonce_value) > 64
       or nonce_value !~ '^[A-Za-z0-9+/]+={0,2}$' then
      raise exception 'Invalid encrypted sample nonce' using errcode = '22023';
    end if;
    if key_version_value is null or key_version_value < 1 or key_version_value > 100 then
      raise exception 'Invalid encrypted sample key version' using errcode = '22023';
    end if;

    if not exists (
      select 1 from public.health_legacy_migration_map
      where legacy_sample_id = legacy_id and user_id = auth.uid()
    ) then
      insert into public.health_samples_e2ee(user_id,ciphertext,nonce,algorithm,key_version,dedupe_hash)
      values (auth.uid(),ciphertext_value,nonce_value,'AES-256-GCM',key_version_value,dedupe_hash_value);
      insert into public.health_legacy_migration_map(legacy_sample_id,user_id)
      values (legacy_id,auth.uid());
      inserted_count := inserted_count + 1;
    end if;
  end loop;
  return inserted_count;
end;
$function$;

CREATE OR REPLACE FUNCTION public.backfill_health_e2ee_dedupe_hashes(p_updates jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  item jsonb;
  updated_count integer := 0;
  row_id uuid;
  hash_value text;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE consent required' using errcode = '42501';
  end if;
  if jsonb_typeof(p_updates) is distinct from 'array' then raise exception 'Invalid backfill payload'; end if;
  if pg_catalog.octet_length(p_updates::text) > 2000000 then raise exception 'Backfill payload too large'; end if;
  if jsonb_array_length(p_updates) > 500 then raise exception 'Backfill batch too large'; end if;

  for item in select value from jsonb_array_elements(p_updates) loop
    if pg_catalog.jsonb_typeof(item) is distinct from 'object' then raise exception 'Invalid backfill record'; end if;
    row_id := (item->>'id')::uuid;
    hash_value := item->>'dedupe_hash';
    if hash_value is null or hash_value !~ '^[0-9a-f]{64}$' then raise exception 'Invalid dedupe hash'; end if;

    update public.health_samples_e2ee as target
    set dedupe_hash = hash_value
    where target.id = row_id
      and target.user_id = auth.uid()
      and target.dedupe_hash is null
      and not exists (
        select 1 from public.health_samples_e2ee as existing
        where existing.user_id = auth.uid()
          and existing.dedupe_hash = hash_value
          and existing.id <> row_id
      );
    updated_count := updated_count + sql%rowcount;
  end loop;
  return updated_count;
end;
$function$;
