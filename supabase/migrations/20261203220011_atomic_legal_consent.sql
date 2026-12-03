-- Save the legal document acceptance and granular decisions atomically.
-- The caller can only write its own current-version consent; the database clock
-- and generated decision_sequence define the authoritative ordering.
create or replace function public.save_legal_consent_atomic(
  p_user_id uuid,
  p_region text,
  p_eula_version text,
  p_privacy_version text,
  p_ip_country text,
  p_opts jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_user_id is null
     or auth.uid() is null
     or auth.uid() is distinct from p_user_id then
    raise exception 'Authenticated account mismatch';
  end if;

  if p_eula_version is distinct from '2026-07-10'
     or p_privacy_version is distinct from '2026-07-10' then
    raise exception 'Unsupported legal document version';
  end if;

  if p_region is null or p_region not in ('EU', 'CA-US', 'BR', 'UK', 'CH', 'OTHER') then
    raise exception 'Invalid legal region';
  end if;

  if p_ip_country is not null and length(p_ip_country) > 2 then
    raise exception 'Invalid IP country';
  end if;

  if p_opts is null or jsonb_typeof(p_opts) is distinct from 'object' then
    raise exception 'Invalid consent options';
  end if;

  if jsonb_typeof(p_opts -> 'health_data') is distinct from 'boolean'
     or jsonb_typeof(p_opts -> 'health_cloud_sync') is distinct from 'boolean'
     or jsonb_typeof(p_opts -> 'financial_data') is distinct from 'boolean'
     or jsonb_typeof(p_opts -> 'ai_processing') is distinct from 'boolean'
     or jsonb_typeof(p_opts -> 'marketing') is distinct from 'boolean' then
    raise exception 'Invalid granular consent values';
  end if;

  insert into public.legal_consent (
    user_id, region, eula_version, privacy_version, ip_country, consented_at, opts
  )
  values (
    p_user_id, p_region, p_eula_version, p_privacy_version, p_ip_country, now(), p_opts
  )
  on conflict (user_id, eula_version, privacy_version) do update
    set region = excluded.region,
        ip_country = excluded.ip_country,
        consented_at = now(),
        opts = excluded.opts;

  insert into public.consent_records (
    user_id, consent_type, granted, legal_version, policy_version
  )
  select
    p_user_id,
    decisions.consent_type,
    (p_opts ->> decisions.consent_type)::boolean,
    p_eula_version,
    p_privacy_version
  from (values
    ('health_data'),
    ('health_cloud_sync'),
    ('financial_data'),
    ('ai_processing'),
    ('marketing')
  ) as decisions(consent_type);

  return true;
end;
$$;

revoke all on function public.save_legal_consent_atomic(uuid, text, text, text, text, jsonb) from public, anon;
grant execute on function public.save_legal_consent_atomic(uuid, text, text, text, text, jsonb) to authenticated;
