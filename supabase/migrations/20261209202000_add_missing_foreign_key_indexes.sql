-- Add covering indexes for foreign keys currently reported by Supabase's
-- database linter. These indexes improve parent-row update/delete checks and
-- common lookups; no application rows or constraints are changed.

create index if not exists appearance_shares_revoked_by_idx
  on pace_private.appearance_shares (revoked_by);
create index if not exists ai_action_log_conversation_id_idx
  on public.ai_action_log (conversation_id);
create index if not exists ai_tool_idempotency_conversation_id_idx
  on public.ai_tool_idempotency (conversation_id);
create index if not exists ai_tool_idempotency_food_log_id_idx
  on public.ai_tool_idempotency (food_log_id);
create index if not exists development_tasks_conversation_id_idx
  on public.development_tasks (conversation_id);
create index if not exists grocery_list_items_created_by_idx
  on public.grocery_list_items (created_by);
create index if not exists grocery_lists_created_by_idx
  on public.grocery_lists (created_by);
create index if not exists nutrition_calibration_feedback_user_id_idx
  on public.nutrition_calibration_feedback (user_id);
create index if not exists nutrition_canonical_dishes_source_id_idx
  on public.nutrition_canonical_dishes (source_id);
create index if not exists nutrition_reference_foods_source_id_idx
  on public.nutrition_reference_foods (source_id);
create index if not exists pantry_items_created_by_idx
  on public.pantry_items (created_by);
create index if not exists workspaces_owner_user_id_idx
  on public.workspaces (owner_user_id);
