-- PaceOS — private, account-scoped notifications for normalized Sport records.
-- This sends only identifiers and operation metadata. Clients reload through
-- user-scoped PostgREST queries; no workout contents are broadcast.
CREATE OR REPLACE FUNCTION pace_private.broadcast_sport_data_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_record_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_user_id := OLD.user_id;
    v_record_id := OLD.id;
  ELSE
    v_user_id := NEW.user_id;
    v_record_id := NEW.id;
  END IF;

  IF v_user_id IS NULL OR v_record_id IS NULL THEN
    RETURN NULL;
  END IF;

  PERFORM realtime.send(
    pg_catalog.jsonb_build_object(
      'table', TG_TABLE_NAME,
      'id', v_record_id,
      'operation', TG_OP
    ),
    'sport_data_changed',
    'pace-user-state:' || v_user_id::text,
    true
  );

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION pace_private.broadcast_sport_data_changed()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sport_workout_sessions_broadcast_event
  ON public.sport_workout_sessions;
CREATE TRIGGER sport_workout_sessions_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_workout_sessions
  FOR EACH ROW
  EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_progression_targets_broadcast_event
  ON public.sport_progression_targets;
CREATE TRIGGER sport_progression_targets_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_progression_targets
  FOR EACH ROW
  EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();
