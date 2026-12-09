-- These tables carry user-specific, billing, AI, nutrition or
-- workspace-scoped records. Their RLS policies are signed-in only; remove the
-- unnecessary table ACL inherited by the public anon API role.
revoke all privileges on table
  public.ai_action_log,
  public.ai_conversations,
  public.ai_messages,
  public.ai_preferences,
  public.billing_customers,
  public.billing_subscriptions,
  public.billing_trials,
  public.development_tasks,
  public.grocery_list_items,
  public.grocery_lists,
  public.notification_log,
  public.nutrition_calibration_feedback,
  public.nutrition_canonical_dishes,
  public.nutrition_dish_references,
  public.nutrition_reference_dishes,
  public.nutrition_reference_foods,
  public.pantry_items,
  public.reminder_debug_log,
  public.sport_exercises,
  public.sport_program_items,
  public.sport_programs,
  public.sport_progression_targets,
  public.sport_workout_exercises,
  public.sport_workout_sessions,
  public.sport_workout_sets
from public, anon;

-- These workspace policies previously targeted PUBLIC but require auth.uid().
-- Make the intended signed-in-only contract explicit at the policy layer too.
alter policy "members manage grocery items"
  on public.grocery_list_items to authenticated;
alter policy "members manage grocery lists"
  on public.grocery_lists to authenticated;
alter policy "members manage pantry"
  on public.pantry_items to authenticated;
