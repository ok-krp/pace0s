-- PaceOS — private, account-scoped notifications for normalized Sport records.
-- Broadcast only identifiers and operation metadata. Clients reload through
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
  v_parent_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_record_id := OLD.id;
  ELSE
    v_record_id := NEW.id;
  END IF;

  -- Tables that carry user_id directly.
  IF TG_TABLE_NAME IN (
    'sport_workout_sessions',
    'sport_progression_targets',
    'sport_exercises',
    'sport_programs'
  ) THEN
    IF TG_OP = 'DELETE' THEN
      v_user_id := OLD.user_id;
    ELSE
      v_user_id := NEW.user_id;
    END IF;

  -- Child rows inherit ownership from their canonical parent.
  ELSIF TG_TABLE_NAME = 'sport_workout_exercises' THEN
    IF TG_OP = 'DELETE' THEN
      v_parent_id := OLD.session_id;
    ELSE
      v_parent_id := NEW.session_id;
    END IF;
    SELECT s.user_id INTO v_user_id
      FROM public.sport_workout_sessions AS s
      WHERE s.id = v_parent_id;

  ELSIF TG_TABLE_NAME = 'sport_workout_sets' THEN
    IF TG_OP = 'DELETE' THEN
      v_parent_id := OLD.workout_exercise_id;
    ELSE
      v_parent_id := NEW.workout_exercise_id;
    END IF;
    SELECT s.user_id INTO v_user_id
      FROM public.sport_workout_exercises AS e
      JOIN public.sport_workout_sessions AS s ON s.id = e.session_id
      WHERE e.id = v_parent_id;

  ELSIF TG_TABLE_NAME = 'sport_program_items' THEN
    IF TG_OP = 'DELETE' THEN
      v_parent_id := OLD.program_id;
    ELSE
      v_parent_id := NEW.program_id;
    END IF;
    SELECT p.user_id INTO v_user_id
      FROM public.sport_programs AS p
      WHERE p.id = v_parent_id;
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

-- Parent and directly-owned records.
DROP TRIGGER IF EXISTS sport_workout_sessions_broadcast_event
  ON public.sport_workout_sessions;
CREATE TRIGGER sport_workout_sessions_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_workout_sessions
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_progression_targets_broadcast_event
  ON public.sport_progression_targets;
CREATE TRIGGER sport_progression_targets_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_progression_targets
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_exercises_broadcast_event
  ON public.sport_exercises;
CREATE TRIGGER sport_exercises_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_exercises
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_programs_broadcast_event
  ON public.sport_programs;
CREATE TRIGGER sport_programs_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_programs
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

-- Child records resolve ownership through their parent rows.
DROP TRIGGER IF EXISTS sport_workout_exercises_broadcast_event
  ON public.sport_workout_exercises;
CREATE TRIGGER sport_workout_exercises_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_workout_exercises
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_workout_sets_broadcast_event
  ON public.sport_workout_sets;
CREATE TRIGGER sport_workout_sets_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_workout_sets
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_program_items_broadcast_event
  ON public.sport_program_items;
CREATE TRIGGER sport_program_items_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_program_items
  FOR EACH ROW EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();
