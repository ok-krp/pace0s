-- PaceOS — private, account-scoped notifications for normalized Sport records.
-- Broadcast only identifiers and operation metadata. Clients reload through
-- user-scoped PostgREST queries; workout contents are never sent over Realtime.
--
-- Ownership is resolved from the owning row for child tables. Updates that
-- move a record between owners notify both accounts; normal same-owner updates
-- emit only one message.

CREATE OR REPLACE FUNCTION pace_private.broadcast_sport_data_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_old_user_id uuid;
  v_new_user_id uuid;
  v_record_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_record_id := OLD.id;
  ELSE
    v_record_id := NEW.id;
  END IF;

  IF v_record_id IS NULL THEN
    RETURN NULL;
  END IF;

  IF TG_OP <> 'INSERT' THEN
    CASE TG_TABLE_NAME
      WHEN 'sport_workout_sessions' THEN
        v_old_user_id := OLD.user_id;
      WHEN 'sport_progression_targets' THEN
        v_old_user_id := OLD.user_id;
      WHEN 'sport_exercises' THEN
        v_old_user_id := OLD.user_id;
      WHEN 'sport_programs' THEN
        v_old_user_id := OLD.user_id;
      WHEN 'sport_program_items' THEN
        SELECT p.user_id INTO v_old_user_id
        FROM public.sport_programs AS p
        WHERE p.id = OLD.program_id;
      WHEN 'sport_workout_exercises' THEN
        SELECT s.user_id INTO v_old_user_id
        FROM public.sport_workout_sessions AS s
        WHERE s.id = OLD.session_id;
      WHEN 'sport_workout_sets' THEN
        SELECT s.user_id INTO v_old_user_id
        FROM public.sport_workout_exercises AS we
        JOIN public.sport_workout_sessions AS s ON s.id = we.session_id
        WHERE we.id = OLD.workout_exercise_id;
      ELSE
        RAISE EXCEPTION 'Unsupported Sport broadcast table: %', TG_TABLE_NAME;
    END CASE;
  END IF;

  IF TG_OP <> 'DELETE' THEN
    CASE TG_TABLE_NAME
      WHEN 'sport_workout_sessions' THEN
        v_new_user_id := NEW.user_id;
      WHEN 'sport_progression_targets' THEN
        v_new_user_id := NEW.user_id;
      WHEN 'sport_exercises' THEN
        v_new_user_id := NEW.user_id;
      WHEN 'sport_programs' THEN
        v_new_user_id := NEW.user_id;
      WHEN 'sport_program_items' THEN
        SELECT p.user_id INTO v_new_user_id
        FROM public.sport_programs AS p
        WHERE p.id = NEW.program_id;
      WHEN 'sport_workout_exercises' THEN
        SELECT s.user_id INTO v_new_user_id
        FROM public.sport_workout_sessions AS s
        WHERE s.id = NEW.session_id;
      WHEN 'sport_workout_sets' THEN
        SELECT s.user_id INTO v_new_user_id
        FROM public.sport_workout_exercises AS we
        JOIN public.sport_workout_sessions AS s ON s.id = we.session_id
        WHERE we.id = NEW.workout_exercise_id;
      ELSE
        RAISE EXCEPTION 'Unsupported Sport broadcast table: %', TG_TABLE_NAME;
    END CASE;
  END IF;

  IF v_old_user_id IS NOT NULL THEN
    PERFORM realtime.send(
      pg_catalog.jsonb_build_object(
        'table', TG_TABLE_NAME,
        'id', v_record_id,
        'operation', TG_OP
      ),
      'sport_data_changed',
      'pace-user-state:' || v_old_user_id::text,
      true
    );
  END IF;

  IF v_new_user_id IS NOT NULL
     AND v_new_user_id IS DISTINCT FROM v_old_user_id THEN
    PERFORM realtime.send(
      pg_catalog.jsonb_build_object(
        'table', TG_TABLE_NAME,
        'id', v_record_id,
        'operation', TG_OP
      ),
      'sport_data_changed',
      'pace-user-state:' || v_new_user_id::text,
      true
    );
  END IF;

  RETURN NULL;
END;
$function$;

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

DROP TRIGGER IF EXISTS sport_exercises_broadcast_event
  ON public.sport_exercises;
CREATE TRIGGER sport_exercises_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_exercises
  FOR EACH ROW
  EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_programs_broadcast_event
  ON public.sport_programs;
CREATE TRIGGER sport_programs_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_programs
  FOR EACH ROW
  EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_program_items_broadcast_event
  ON public.sport_program_items;
CREATE TRIGGER sport_program_items_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_program_items
  FOR EACH ROW
  EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_workout_exercises_broadcast_event
  ON public.sport_workout_exercises;
CREATE TRIGGER sport_workout_exercises_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_workout_exercises
  FOR EACH ROW
  EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();

DROP TRIGGER IF EXISTS sport_workout_sets_broadcast_event
  ON public.sport_workout_sets;
CREATE TRIGGER sport_workout_sets_broadcast_event
  AFTER INSERT OR UPDATE OR DELETE ON public.sport_workout_sets
  FOR EACH ROW
  EXECUTE FUNCTION pace_private.broadcast_sport_data_changed();
