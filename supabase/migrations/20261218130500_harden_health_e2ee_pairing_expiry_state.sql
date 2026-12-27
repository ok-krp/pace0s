-- Expired pairing sessions must release the initiator's partial-unique slot.
-- Never raise after changing status/counters: an exception would roll back the
-- UPDATE in the same PostgreSQL transaction.
begin;

-- New sessions use the bounded-context HKDF protocol. Existing v1 sessions
-- retain their recorded version and naturally expire without being reinterpreted.
alter table public.health_e2ee_pairing_sessions
  alter column protocol_version set default 'pace-health-pairing-v2';

create or replace function public.create_pairing_session(
  p_initiator_device_id uuid,
  p_secret_hash text,
  p_challenge text,
  p_ephemeral_pub jsonb,
  p_expires_in_seconds integer default 300
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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

  -- This partial index only excludes pending/joined/confirmed sessions.
  -- Expire timed-out rows before inserting a replacement session.
  update public.health_e2ee_pairing_sessions
  set status = 'expired', updated_at = now()
  where user_id = auth.uid()
    and initiator_device_id = p_initiator_device_id
    and status in ('pending','joined','confirmed')
    and expires_at <= now();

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
$$;

create or replace function public.join_pairing_session(
  p_session_id uuid,
  p_secret_plaintext text,
  p_recipient_device_id uuid,
  p_ephemeral_pub jsonb
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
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
  if v_session.status <> 'pending' then
    raise exception 'Invalid state transition';
  end if;

  if v_session.expires_at <= now() then
    update public.health_e2ee_pairing_sessions
    set status = 'expired', updated_at = now()
    where id = p_session_id;
    return false;
  end if;

  if v_session.locked_until is not null and v_session.locked_until > now() then
    raise exception 'Session locked due to brute force protection';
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
$$;

create or replace function public.get_pairing_session(
  p_session_id uuid
) returns table (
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
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if not public.has_current_health_e2ee_consent() then
    raise exception 'Health E2EE consent required' using errcode = '42501';
  end if;

  update public.health_e2ee_pairing_sessions as pairing_session
  set status = 'expired', updated_at = now()
  where pairing_session.id = p_session_id
    and pairing_session.user_id = auth.uid()
    and pairing_session.status in ('pending','joined','confirmed')
    and pairing_session.expires_at <= now();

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
    and s.status in ('pending','joined','confirmed')
    and s.expires_at > now();
end;
$$;

create or replace function public.confirm_pairing_session(
  p_session_id uuid,
  p_initiator_device_id uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $health_confirm$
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
    return;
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
$health_confirm$;

create or replace function public.create_pairing_envelope(
  p_session_id uuid,
  p_sender_device_id uuid,
  p_recipient_device_id uuid,
  p_envelope text,
  p_key_version integer,
  p_algorithm text
) returns uuid
language plpgsql
security definer
set search_path = ''
as $health_envelope$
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

  if p_envelope is null
     or pg_catalog.length(p_envelope) < 1
     or pg_catalog.length(p_envelope) > 100000 then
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
    return null;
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
$health_envelope$;

create or replace function public.complete_pairing_session(
  p_session_id uuid,
  p_recipient_device_id uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $health_complete$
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
    return;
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
$health_complete$;

revoke all on function public.create_pairing_session(uuid,text,text,jsonb,integer) from public, anon;
revoke all on function public.join_pairing_session(uuid,text,uuid,jsonb) from public, anon;
revoke all on function public.get_pairing_session(uuid) from public, anon;
grant execute on function public.create_pairing_session(uuid,text,text,jsonb,integer) to authenticated;
grant execute on function public.join_pairing_session(uuid,text,uuid,jsonb) to authenticated;
grant execute on function public.get_pairing_session(uuid) to authenticated;

revoke all on function public.confirm_pairing_session(uuid,uuid) from public, anon;
revoke all on function public.create_pairing_envelope(uuid,uuid,uuid,text,integer,text) from public, anon;
revoke all on function public.complete_pairing_session(uuid,uuid) from public, anon;
grant execute on function public.confirm_pairing_session(uuid,uuid) to authenticated;
grant execute on function public.create_pairing_envelope(uuid,uuid,uuid,text,integer,text) to authenticated;
grant execute on function public.complete_pairing_session(uuid,uuid) to authenticated;

commit;
