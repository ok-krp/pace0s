-- These legacy helpers are not anonymous APIs. Current Health E2EE RLS
-- policies invoke the consent helper only for authenticated sessions, and
-- current Nutrition code uses the v2 RPC.
revoke execute on function public.has_current_health_e2ee_consent()
  from public, anon;
grant execute on function public.has_current_health_e2ee_consent()
  to authenticated, service_role;

revoke execute on function public.insert_coach_ai_food_idempotent(
  uuid, uuid, text, text, text, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric
) from public, anon;
grant execute on function public.insert_coach_ai_food_idempotent(
  uuid, uuid, text, text, text, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric
) to authenticated, service_role;
