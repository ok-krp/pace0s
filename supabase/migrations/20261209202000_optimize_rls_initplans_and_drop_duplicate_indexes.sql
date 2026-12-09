-- Evaluate auth context once per statement in the remaining public RLS policies.
-- This preserves each policy's predicate while avoiding per-row auth.uid()/auth.jwt() calls.
do $$
declare
  policy_row record;
  using_expression text;
  check_expression text;
begin
  for policy_row in
    select schemaname, tablename, policyname, qual, with_check
    from pg_catalog.pg_policies
    where schemaname = 'public'
      and (
        lower(coalesce(qual, '')) like '%auth.uid()%'
        or lower(coalesce(with_check, '')) like '%auth.uid()%'
        or lower(coalesce(qual, '')) like '%auth.jwt()%'
        or lower(coalesce(with_check, '')) like '%auth.jwt()%'
        or lower(coalesce(qual, '')) like '%auth.role()%'
        or lower(coalesce(with_check, '')) like '%auth.role()%'
      )
      and lower(coalesce(qual, '') || coalesce(with_check, '')) not like '%select auth.uid()%'
      and lower(coalesce(qual, '') || coalesce(with_check, '')) not like '%select auth.jwt()%'
      and lower(coalesce(qual, '') || coalesce(with_check, '')) not like '%select auth.role()%'
  loop
    using_expression := case
      when policy_row.qual is null then null
      else pg_catalog.replace(
        pg_catalog.replace(
          pg_catalog.replace(policy_row.qual, 'auth.uid()', '(select auth.uid())'),
          'auth.jwt()', '(select auth.jwt())'
        ),
        'auth.role()', '(select auth.role())'
      )
    end;

    check_expression := case
      when policy_row.with_check is null then null
      else pg_catalog.replace(
        pg_catalog.replace(
          pg_catalog.replace(policy_row.with_check, 'auth.uid()', '(select auth.uid())'),
          'auth.jwt()', '(select auth.jwt())'
        ),
        'auth.role()', '(select auth.role())'
      )
    end;

    if using_expression is not null and check_expression is not null then
      execute pg_catalog.format(
        'alter policy %I on %I.%I using (%s) with check (%s)',
        policy_row.policyname, policy_row.schemaname, policy_row.tablename,
        using_expression, check_expression
      );
    elsif using_expression is not null then
      execute pg_catalog.format(
        'alter policy %I on %I.%I using (%s)',
        policy_row.policyname, policy_row.schemaname, policy_row.tablename,
        using_expression
      );
    elsif check_expression is not null then
      execute pg_catalog.format(
        'alter policy %I on %I.%I with check (%s)',
        policy_row.policyname, policy_row.schemaname, policy_row.tablename,
        check_expression
      );
    end if;
  end loop;
end;
$$;

-- Remove only verified duplicate indexes. Keep the index backing the
-- profiles.user_id unique constraint and the more-used index in each pair.
drop index if exists public.idx_food_log_user_date;
drop index if exists public.idx_food_scans_user;
drop index if exists public.health_samples_user_type_ts_idx;
drop index if exists public.profiles_user_id_unique_idx;
