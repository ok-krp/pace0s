-- Remove recursive RLS dependencies between workspaces and workspace_members.
-- Private SECURITY DEFINER predicates bypass RLS as the migration owner, while
-- preserving the caller's auth.uid() for membership decisions.

create or replace function pace_private.is_workspace_owner(p_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.workspaces as w
    where w.id = p_workspace_id
      and w.owner_user_id = (select auth.uid())
  );
$function$;

create or replace function pace_private.is_workspace_member(p_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.workspace_members as wm
    where wm.workspace_id = p_workspace_id
      and wm.user_id = (select auth.uid())
  );
$function$;

revoke all on function pace_private.is_workspace_owner(uuid) from public, anon, authenticated;
revoke all on function pace_private.is_workspace_member(uuid) from public, anon, authenticated;
grant usage on schema pace_private to authenticated;
grant execute on function pace_private.is_workspace_owner(uuid) to authenticated;
grant execute on function pace_private.is_workspace_member(uuid) to authenticated;

-- Collaboration tables are private to signed-in workspace users.
revoke all on table public.workspaces, public.workspace_members from public, anon;
grant select, insert, update, delete on table public.workspaces, public.workspace_members to authenticated;

drop policy if exists "workspace owners manage membership" on public.workspace_members;
drop policy if exists "members can read their membership or owners can list members" on public.workspace_members;

create policy "members can read their membership or owners can list members"
on public.workspace_members
for select
to authenticated
using (
  user_id = (select auth.uid())
  or pace_private.is_workspace_owner(workspace_id)
);

create policy "workspace owners can add members"
on public.workspace_members
for insert
to authenticated
with check (pace_private.is_workspace_owner(workspace_id));

create policy "workspace owners can update members"
on public.workspace_members
for update
to authenticated
using (pace_private.is_workspace_owner(workspace_id))
with check (pace_private.is_workspace_owner(workspace_id));

create policy "workspace owners can remove members"
on public.workspace_members
for delete
to authenticated
using (pace_private.is_workspace_owner(workspace_id));

drop policy if exists "workspace members can read workspaces" on public.workspaces;
drop policy if exists "owners can create workspaces" on public.workspaces;
drop policy if exists "workspace owners can update workspaces" on public.workspaces;

create policy "workspace members can read workspaces"
on public.workspaces
for select
to authenticated
using (
  owner_user_id = (select auth.uid())
  or pace_private.is_workspace_member(id)
);

create policy "owners can create workspaces"
on public.workspaces
for insert
to authenticated
with check (owner_user_id = (select auth.uid()));

create policy "workspace owners can update workspaces"
on public.workspaces
for update
to authenticated
using (owner_user_id = (select auth.uid()))
with check (owner_user_id = (select auth.uid()));

-- Keep one authenticated-only policy per operation; old per-command policies
-- duplicated each corresponding FOR ALL policy and recalculated auth.uid per row.
alter policy "Users manage own push subscriptions"
on public.push_subscriptions
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete own push subscriptions" on public.push_subscriptions;
drop policy if exists "Users can insert own push subscriptions" on public.push_subscriptions;
drop policy if exists "Users can view own push subscriptions" on public.push_subscriptions;
drop policy if exists "Users can update own push subscriptions" on public.push_subscriptions;

alter policy "Users can manage own reminders"
on public.reminder_settings
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete own reminders" on public.reminder_settings;
drop policy if exists "Users can create own reminders" on public.reminder_settings;
drop policy if exists "Users can view own reminders" on public.reminder_settings;
drop policy if exists "Users can update own reminders" on public.reminder_settings;

revoke all on table public.push_subscriptions, public.reminder_settings from public, anon;
grant select, insert, update, delete on table public.push_subscriptions, public.reminder_settings to authenticated;
