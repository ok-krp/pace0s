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
      -- owner_id is the supported ownership field. Read deprecated owner
      -- through the row JSON so the function does not depend on that column
      -- surviving future Storage schema upgrades.
      o.owner_id = p_user_id::text
      or (to_jsonb(o) ->> 'owner') = p_user_id::text
      -- Objects created with a service key or in the Dashboard can have no
      -- Storage owner. The Pace app's two user-owned buckets are namespaced
      -- by the authenticated user ID; only those exact top-level prefixes
      -- are used as a fallback for ownerless legacy objects.
      or (
        o.owner_id is null
        and o.bucket_id in ('nutrition-ai', 'pace-wallpapers')
        and split_part(o.name, '/', 1) = p_user_id::text
        and (
          to_jsonb(o) ->> 'owner' is null
          or (to_jsonb(o) ->> 'owner') = p_user_id::text
        )
      )
    )
  order by o.bucket_id, o.name;
$$;

revoke all on function public.list_account_storage_objects(uuid) from public, anon, authenticated;
grant execute on function public.list_account_storage_objects(uuid) to service_role;
