-- Expired pairing sessions must release the initiator's partial-unique slot.
-- Never raise after changing status/counters: an exception would roll back the
-- UPDATE in the same PostgreSQL transaction.
begin;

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

revoke all on function public.create_pairing_session(uuid,text,text,jsonb,integer) from public, anon;
revoke all on function public.join_pairing_session(uuid,text,uuid,jsonb) from public, anon;
revoke all on function public.get_pairing_session(uuid) from public, anon;
grant execute on function public.create_pairing_session(uuid,text,text,jsonb,integer) to authenticated;
grant execute on function public.join_pairing_session(uuid,text,uuid,jsonb) to authenticated;
grant execute on function public.get_pairing_session(uuid) to authenticated;

commit;
