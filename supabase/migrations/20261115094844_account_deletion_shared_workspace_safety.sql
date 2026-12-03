-- Preserve collaborative workspace data during account deletion.
-- Shared content keeps its rows; deleted authors become NULL. Empty owned workspaces
-- are removed by prepare_account_deletion(), while populated ones are transferred.

alter table public.grocery_lists
  alter column created_by drop not null;
alter table public.grocery_lists
  drop constraint grocery_lists_created_by_fkey;
alter table public.grocery_lists
  add constraint grocery_lists_created_by_fkey
  foreign key (created_by) references auth.users(id) on delete set null;

alter table public.grocery_list_items
  alter column created_by drop not null;
alter table public.grocery_list_items
  drop constraint grocery_list_items_created_by_fkey;
alter table public.grocery_list_items
  add constraint grocery_list_items_created_by_fkey
  foreign key (created_by) references auth.users(id) on delete set null;

alter table public.pantry_items
  alter column created_by drop not null;
alter table public.pantry_items
  drop constraint pantry_items_created_by_fkey;
alter table public.pantry_items
  add constraint pantry_items_created_by_fkey
  foreign key (created_by) references auth.users(id) on delete set null;

-- Prevent an accidental Auth deletion from cascading away a shared workspace.
alter table public.workspaces
  drop constraint workspaces_owner_user_id_fkey;
alter table public.workspaces
  add constraint workspaces_owner_user_id_fkey
  foreign key (owner_user_id) references auth.users(id) on delete restrict;

-- Keep a minimal, anonymised deletion-request record after the Auth user is removed.
alter table public.data_deletion_requests
  alter column user_id drop not null;
alter table public.data_deletion_requests
  drop constraint data_deletion_requests_user_id_fkey;
alter table public.data_deletion_requests
  add constraint data_deletion_requests_user_id_fkey
  foreign key (user_id) references auth.users(id) on delete set null;

create or replace function public.prepare_account_deletion(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_successor uuid;
  v_transferred integer := 0;
  v_deleted integer := 0;
begin
  if p_user_id is null then
    raise exception 'account deletion user id is required';
  end if;

  for v_workspace_id in
    select w.id
    from public.workspaces w
    where w.owner_user_id = p_user_id
    order by w.id
    for update
  loop
    v_successor := null;

    select wm.user_id
      into v_successor
    from public.workspace_members wm
    where wm.workspace_id = v_workspace_id
      and wm.user_id <> p_user_id
    order by
      case wm.role when 'admin' then 0 when 'member' then 1 else 2 end,
      wm.created_at,
      wm.user_id
    limit 1
    for update;

    if v_successor is null then
      -- No surviving member: this is an orphaned/private workspace.
      -- Cascading child deletes are confined to this workspace.
      delete from public.workspaces where id = v_workspace_id;
      v_deleted := v_deleted + 1;
    else
      -- Transfer ownership before deleting the former owner.
      update public.workspaces
      set owner_user_id = v_successor,
          updated_at = now()
      where id = v_workspace_id;

      insert into public.workspace_members (workspace_id, user_id, role)
      values (v_workspace_id, v_successor, 'owner')
      on conflict (workspace_id, user_id)
      do update set role = 'owner';

      v_transferred := v_transferred + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'transferred_workspaces', v_transferred,
    'deleted_private_workspaces', v_deleted
  );
end;
$$;

revoke all on function public.prepare_account_deletion(uuid) from public, anon, authenticated;
grant execute on function public.prepare_account_deletion(uuid) to service_role;

-- Serialize deletion claims per account and reuse pending requests.
-- Reclaim a processing request only after the server-side timeout has elapsed.
create or replace function public.claim_account_deletion_request(p_user_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request_id uuid;
  v_status text;
  v_updated_at timestamptz;
begin
  if p_user_id is null then
    raise exception 'User ID required';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text, 0)
  );

  select request.id, request.status, request.updated_at
    into v_request_id, v_status, v_updated_at
    from public.data_deletion_requests request
    where request.user_id = p_user_id
      and request.status in ('pending', 'processing')
    order by request.created_at desc, request.id desc
    limit 1
    for update;

  if found then
    if v_status = 'processing' and v_updated_at > now() - interval '30 minutes' then
      raise exception 'Account deletion is already processing';
    end if;

    update public.data_deletion_requests
      set status = 'processing',
          updated_at = now(),
          completed_at = null,
          error_code = null
      where id = v_request_id
        and user_id = p_user_id
        and status in ('pending', 'processing')
      returning id into v_request_id;

    if v_request_id is null then
      raise exception 'Account deletion request claim lost a race';
    end if;
    return v_request_id;
  end if;

  insert into public.data_deletion_requests (user_id, status)
    values (p_user_id, 'processing')
    returning id into v_request_id;

  return v_request_id;
end;
$$;

revoke all on function public.claim_account_deletion_request(uuid) from public, anon, authenticated;
grant execute on function public.claim_account_deletion_request(uuid) to service_role;