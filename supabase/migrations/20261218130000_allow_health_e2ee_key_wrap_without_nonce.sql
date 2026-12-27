-- ECDH + AES-KW envelopes do not use an AEAD nonce.
-- The legacy GCM envelope format continues to require one.
begin;

alter table public.health_e2ee_key_envelopes
  alter column nonce drop not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.health_e2ee_key_envelopes'::regclass
      and conname = 'health_e2ee_key_envelopes_gcm_nonce_required'
  ) then
    alter table public.health_e2ee_key_envelopes
      add constraint health_e2ee_key_envelopes_gcm_nonce_required
      check (
        algorithm <> 'ECDH-P256/AES-256-GCM'
        or nonce is not null
      ) not valid;
  end if;
end
$$;

comment on column public.health_e2ee_key_envelopes.nonce is
  'Nullable for AES-KW key envelopes; required for legacy AES-256-GCM envelopes.';

commit;
