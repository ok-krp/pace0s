-- Harden the legacy coach-food RPC retained for older authenticated clients.
-- It remains invoker-security and keeps the existing signature, but now fails
-- closed for anonymous/null identities and requires current cloud-sync consent.
create or replace function public.insert_coach_ai_food_idempotent(
  p_user_id uuid,
  p_conversation_id uuid,
  p_tool_call_id text,
  p_name text,
  p_meal text,
  p_kcal numeric,
  p_protein_g numeric,
  p_carbs_g numeric,
  p_fat_g numeric,
  p_fiber_g numeric,
  p_sugar_g numeric,
  p_sodium_mg numeric,
  p_grams numeric
) returns table(id uuid, log_date date, inserted boolean)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_key text;
  v_reserved uuid;
  v_id uuid;
  v_log_date date;
  v_sync_cloud_allowed boolean := false;
begin
  if auth.uid() is null or p_user_id is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select coalesce(lc.opts @> '{"sync_cloud": true}'::jsonb, false)
    into v_sync_cloud_allowed
  from public.legal_consent lc
  where lc.user_id = auth.uid()
    and lc.eula_version = '2026-07-10'
    and lc.privacy_version = '2026-07-10'
  order by lc.consented_at desc
  limit 1;

  if not coalesce(v_sync_cloud_allowed, false) then
    raise exception 'cloud sync consent required' using errcode = '42501';
  end if;

  if p_conversation_id is null
     or p_tool_call_id is null
     or pg_catalog.btrim(p_tool_call_id) = ''
     or p_name is null
     or pg_catalog.btrim(p_name) = ''
     or p_meal is null
     or pg_catalog.btrim(p_meal) = ''
     or p_kcal is null or p_kcal < 0
     or p_protein_g is null or p_protein_g < 0
     or p_carbs_g is null or p_carbs_g < 0
     or p_fat_g is null or p_fat_g < 0
     or coalesce(p_fiber_g, 0) < 0
     or coalesce(p_sugar_g, 0) < 0
     or coalesce(p_sodium_mg, 0) < 0
     or p_grams is null or p_grams <= 0 then
    raise exception 'invalid nutrition entry' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from public.ai_conversations c
    where c.id = p_conversation_id
      and c.user_id = p_user_id
      and c.agent_type = 'coach'
  ) then
    raise exception 'conversation not owned by caller' using errcode = '42501';
  end if;

  v_key := p_conversation_id::text || ':' || p_tool_call_id;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_key, 0));

  insert into public.ai_tool_idempotency (
    idempotency_key, user_id, conversation_id, tool_name
  )
  values (v_key, p_user_id, p_conversation_id, 'add_food')
  on conflict (idempotency_key) do nothing;

  select i.food_log_id
    into v_reserved
  from public.ai_tool_idempotency i
  where i.idempotency_key = v_key
    and i.user_id = p_user_id
    and i.conversation_id = p_conversation_id
    and i.tool_name = 'add_food';

  if v_reserved is not null then
    select f.id, f.log_date
      into v_id, v_log_date
    from public.food_log f
    where f.id = v_reserved
      and f.user_id = p_user_id;

    if v_id is not null then
      return query select v_id, v_log_date, false;
      return;
    end if;
  end if;

  insert into public.food_log (
    user_id, name, meal, kcal, protein_g, carbs_g, fat_g,
    fiber_g, sugar_g, sodium_mg, source
  )
  values (
    p_user_id,
    pg_catalog.btrim(p_name) || ' (' || pg_catalog.round(p_grams)::text || ' g)',
    pg_catalog.btrim(p_meal),
    p_kcal, p_protein_g, p_carbs_g, p_fat_g,
    p_fiber_g, p_sugar_g, p_sodium_mg, 'coach_ai'
  )
  returning food_log.id, food_log.log_date into v_id, v_log_date;

  update public.ai_tool_idempotency i
    set food_log_id = v_id
  where i.idempotency_key = v_key
    and i.user_id = p_user_id
    and i.conversation_id = p_conversation_id
    and i.tool_name = 'add_food';

  return query select v_id, v_log_date, true;
end;
$function$;

revoke all on function public.insert_coach_ai_food_idempotent(
  uuid, uuid, text, text, text, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric
) from public, anon;
grant execute on function public.insert_coach_ai_food_idempotent(
  uuid, uuid, text, text, text, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric
) to authenticated, service_role;
