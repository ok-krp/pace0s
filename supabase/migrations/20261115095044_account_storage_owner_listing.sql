-- Read only the storage objects owned by a user so the trusted server can
-- remove them through the Storage API before deleting the Auth account.
create or replace function public.list_account_storage_objects(p_user_id uuid)
returns table(bucket_id text, name text)
language sql
stable
security definer
set search_path = ''
as $$
  select o.bucket_id, o.name
  from storage.objects o
  where p_user_id is not null
    and o.bucket_id is not null
    and o.name is not null
    and (
      -- The current owner_id column is authoritative whenever populated.
      o.owner_id = p_user_id::text
      or (
        -- Fall back to the deprecated owner field only for rows that do not
        -- have owner_id populated; never let a conflicting legacy value
        -- override a different modern owner_id.
        o.owner_id is null
        and (
          (to_jsonb(o) ->> 'owner') = p_user_id::text
          or (
            to_jsonb(o) ->> 'owner' is null
            and o.bucket_id in ('nutrition-ai', 'pace-wallpapers')
            and split_part(o.name, '/', 1) = p_user_id::text
          )
        )
      )
    )
  order by o.bucket_id, o.name;
$$;

revoke all on function public.list_account_storage_objects(uuid) from public, anon, authenticated;
grant execute on function public.list_account_storage_objects(uuid) to service_role;
