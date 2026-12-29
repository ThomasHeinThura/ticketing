CREATE INDEX IF NOT EXISTS activity_work_item_imported_created_idx
  ON activity (work_item_id, created_at)
  WHERE verb = 'created' AND origin = 'imported';
--> statement-breakpoint
-- v22: imported items are counted on the day of their imported `created` activity. This function is kept
-- verbatim from 0208 apart from the work_item day addition and the new `activity` branch.
CREATE OR REPLACE FUNCTION taskdesk_invalidate_snapshot_fact_source()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old jsonb := '{}'::jsonb;
  v_new jsonb := '{}'::jsonb;
  v_changed boolean := TG_OP <> 'UPDATE';
  v_index integer;
  v_workspaces text[] := ARRAY[]::text[];
  v_days date[] := ARRAY[]::date[];
  v_workspace_id text;
  v_day date;
  v_broad boolean := false;
  v_all_workspaces boolean := false;
  v_old_id text;
  v_new_id text;
  v_dimension_changed boolean := false;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_old := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN v_new := to_jsonb(NEW); END IF;

  IF TG_OP = 'UPDATE' THEN
    FOR v_index IN 0..TG_NARGS - 1 LOOP
      IF (v_old -> TG_ARGV[v_index]) IS DISTINCT FROM (v_new -> TG_ARGV[v_index]) THEN
        v_changed := true;
        EXIT;
      END IF;
    END LOOP;
    IF NOT v_changed THEN RETURN NEW; END IF;
  END IF;

  -- The snapshot writer maintains its own markers: its fact DML must not invalidate its day.
  IF TG_TABLE_NAME = 'metric_snapshot'
     AND current_setting('taskdesk.snapshot_writer', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  -- P5-R2-01: a brand-new project, state, state template or KB article has no past facts yet (no
  -- item, deflection or state history refers to it), so its INSERT cannot move a closed day.
  IF TG_OP = 'INSERT' AND TG_TABLE_NAME IN ('project', 'state', 'state_template', 'kb_article') THEN
    RETURN NEW;
  END IF;

  v_old_id := v_old ->> 'id';
  v_new_id := v_new ->> 'id';

  IF TG_TABLE_NAME = 'work_item' THEN
    v_workspaces := ARRAY[v_old ->> 'workspace_id', v_new ->> 'workspace_id'];
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'created_at'), taskdesk_snapshot_day_of(v_new ->> 'created_at'),
      taskdesk_snapshot_day_of(v_old ->> 'resolved_at'), taskdesk_snapshot_day_of(v_new ->> 'resolved_at'),
      taskdesk_snapshot_day_of(v_old ->> 'first_response_at'), taskdesk_snapshot_day_of(v_new ->> 'first_response_at')
    ];
    -- v3 report facts count an imported item on the creation day of its imported `created` activity,
    -- so a change to the item must also reopen that day (delete, move, priority, assignee ...).
    v_days := v_days || COALESCE((
      SELECT array_agg(taskdesk_snapshot_day_of(a.created_at::text)) FROM activity a
      WHERE a.work_item_id IN (v_old_id, v_new_id) AND a.verb = 'created' AND a.origin = 'imported'
    ), ARRAY[]::date[]);
    -- Dimensions of the related day-keyed facts come from the work item: only when one of them
    -- (or the item's visibility) changed do those facts' days need to be invalidated too.
    v_dimension_changed := TG_OP <> 'UPDATE'
      OR (v_old -> 'project_id') IS DISTINCT FROM (v_new -> 'project_id')
      OR (v_old -> 'type_id') IS DISTINCT FROM (v_new -> 'type_id')
      OR (v_old -> 'priority') IS DISTINCT FROM (v_new -> 'priority')
      OR (v_old -> 'assignee_id') IS DISTINCT FROM (v_new -> 'assignee_id')
      OR (v_old -> 'requester_id') IS DISTINCT FROM (v_new -> 'requester_id')
      OR (v_old -> 'deleted_at') IS DISTINCT FROM (v_new -> 'deleted_at');
    IF v_dimension_changed AND TG_OP <> 'INSERT' THEN
      v_days := v_days || COALESCE((SELECT array_agg(d) FROM (
        SELECT taskdesk_snapshot_day_of(c.due_at::text) AS d FROM work_item_sla_cache c WHERE c.work_item_id = v_old_id AND c.due_at IS NOT NULL
        UNION SELECT taskdesk_snapshot_day_of(r.created_at::text) FROM satisfaction_rating r WHERE r.work_item_id = v_old_id
        UNION SELECT taskdesk_snapshot_day_of(e.started_at::text) FROM sla_escalation e WHERE e.work_item_id = v_old_id
        UNION SELECT t.date::date FROM time_entry t WHERE t.work_item_id = v_old_id
        UNION SELECT x.date::date FROM cost_entry x WHERE x.work_item_id = v_old_id
      ) related), ARRAY[]::date[]);
    END IF;
  ELSIF TG_TABLE_NAME = 'activity' THEN
    -- Only an imported `created` row moves a fact day (the item's effective creation day and the
    -- durations of the day it resolved on); every other activity row is irrelevant to reports.
    IF NOT ((v_old ->> 'verb' = 'created' AND v_old ->> 'origin' = 'imported')
         OR (v_new ->> 'verb' = 'created' AND v_new ->> 'origin' = 'imported')) THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
    v_workspaces := ARRAY[v_old ->> 'workspace_id', v_new ->> 'workspace_id'];
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'created_at'), taskdesk_snapshot_day_of(v_new ->> 'created_at')
    ] || COALESCE((SELECT array_agg(d) FROM (
      SELECT taskdesk_snapshot_day_of(w.created_at::text) AS d FROM work_item w WHERE w.id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id')
      UNION SELECT taskdesk_snapshot_day_of(w.resolved_at::text) FROM work_item w WHERE w.id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id')
      -- Removing one imported creation moves the effective day to the next one.
      UNION SELECT taskdesk_snapshot_day_of(a.created_at::text) FROM activity a
        WHERE a.work_item_id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id')
          AND a.verb = 'created' AND a.origin = 'imported'
    ) item_days), ARRAY[]::date[]);
  ELSIF TG_TABLE_NAME = 'work_item_sla_cache' THEN
    SELECT array_agg(DISTINCT w.workspace_id) INTO v_workspaces FROM work_item w
    WHERE w.id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id');
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'due_at'), taskdesk_snapshot_day_of(v_new ->> 'due_at')
    ] || COALESCE((SELECT array_agg(d) FROM (
      SELECT taskdesk_snapshot_day_of(w.resolved_at::text) AS d FROM work_item w WHERE w.id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id')
      UNION SELECT taskdesk_snapshot_day_of(w.first_response_at::text) FROM work_item w WHERE w.id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id')
    ) settled), ARRAY[]::date[]);
  ELSIF TG_TABLE_NAME = 'satisfaction_rating' THEN
    SELECT array_agg(DISTINCT w.workspace_id) INTO v_workspaces FROM work_item w
    WHERE w.id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id');
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'created_at'), taskdesk_snapshot_day_of(v_new ->> 'created_at')
    ];
  ELSIF TG_TABLE_NAME = 'submission' THEN
    -- A submission supplies the request type of its item's rating facts.
    SELECT array_agg(DISTINCT w.workspace_id) INTO v_workspaces FROM work_item w
    WHERE w.id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id');
    SELECT array_agg(DISTINCT taskdesk_snapshot_day_of(r.created_at::text)) INTO v_days
    FROM satisfaction_rating r WHERE r.work_item_id IN (v_old ->> 'work_item_id', v_new ->> 'work_item_id');
  ELSIF TG_TABLE_NAME IN ('time_entry', 'cost_entry') THEN
    v_workspaces := ARRAY[v_old ->> 'workspace_id', v_new ->> 'workspace_id'];
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'date'), taskdesk_snapshot_day_of(v_new ->> 'date')
    ];
  ELSIF TG_TABLE_NAME = 'sla_escalation' THEN
    v_workspaces := ARRAY[v_old ->> 'workspace_id', v_new ->> 'workspace_id'];
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'started_at'), taskdesk_snapshot_day_of(v_new ->> 'started_at')
    ];
  ELSIF TG_TABLE_NAME = 'deflection_event' THEN
    v_workspaces := ARRAY[v_old ->> 'workspace_id', v_new ->> 'workspace_id'];
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'created_at'), taskdesk_snapshot_day_of(v_new ->> 'created_at')
    ];
  ELSIF TG_TABLE_NAME = 'cycle' THEN
    v_workspaces := ARRAY[v_old ->> 'workspace_id', v_new ->> 'workspace_id'];
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'completed_at'), taskdesk_snapshot_day_of(v_new ->> 'completed_at')
    ];
  ELSIF TG_TABLE_NAME = 'cycle_snapshot' THEN
    SELECT array_agg(DISTINCT c.workspace_id), array_agg(DISTINCT taskdesk_snapshot_day_of(c.completed_at::text))
    INTO v_workspaces, v_days FROM cycle c
    WHERE c.id IN (v_old ->> 'cycle_id', v_new ->> 'cycle_id') AND c.completed_at IS NOT NULL;
  ELSIF TG_TABLE_NAME = 'metric_snapshot' THEN
    v_workspaces := ARRAY[v_old ->> 'workspace_id', v_new ->> 'workspace_id'];
    v_days := ARRAY[
      taskdesk_snapshot_day_of(v_old ->> 'period_start'), taskdesk_snapshot_day_of(v_new ->> 'period_start')
    ];
  ELSIF TG_TABLE_NAME = 'person' AND TG_OP = 'UPDATE' THEN
    -- P5-R2-01: a changed user link moves only the cost-entry creator facts of entries created by
    -- the old or the new user (ce_creator joins person.user_id = cost_entry.created_by). Those
    -- (workspace, day) pairs are invalidated through the per-day path; every other workspace and day
    -- keeps its markers. A placeholder person linked on first sign-in usually has none at all.
    FOR v_workspace_id, v_day IN
      SELECT DISTINCT ce.workspace_id, ce.date::date FROM cost_entry ce
      WHERE ce.created_by IS NOT NULL
        AND ce.created_by IN (v_old ->> 'user_id', v_new ->> 'user_id')
      ORDER BY 1, 2
    LOOP
      PERFORM taskdesk_snapshot_invalidate_day(v_workspace_id, v_day);
    END LOOP;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'person' THEN
    -- Erasure (DELETE) keeps the instance-wide epoch bump: it is rare and its reach is unbounded.
    v_broad := true;
    v_all_workspaces := true;
    IF TG_OP = 'DELETE' THEN
      -- JSON dimensions outlive their source FKs, so facts naming an erased person's opaque
      -- identifier are removed. This is the erasure path only, not a per-update scan.
      DELETE FROM metric_snapshot ms
      WHERE ms.dimensions ->> 'assigneeId' = v_old_id
         OR ms.dimensions ->> 'requesterId' = v_old_id
         OR ms.dimensions ->> 'personId' = v_old_id
         OR ms.dimensions ->> 'creatorId' = v_old_id
         OR ms.dimensions ->> 'escalationPersonId' = v_old_id;
    END IF;
  ELSIF TG_TABLE_NAME = 'state' THEN
    v_broad := true;
    SELECT array_agg(DISTINCT p.workspace_id) INTO v_workspaces FROM project p
    WHERE p.id IN (v_old ->> 'project_id', v_new ->> 'project_id');
  ELSE
    -- project, state_template, kb_article: a change can reach facts of any day.
    v_broad := true;
    v_workspaces := ARRAY[v_old ->> 'workspace_id', v_new ->> 'workspace_id'];
  END IF;

  IF v_broad THEN
    IF v_all_workspaces THEN
      INSERT INTO metric_snapshot_epoch (workspace_id, epoch)
      SELECT w.id, 1 FROM workspace w
      ON CONFLICT (workspace_id) DO UPDATE SET epoch = metric_snapshot_epoch.epoch + 1;
    ELSE
      INSERT INTO metric_snapshot_epoch (workspace_id, epoch)
      SELECT DISTINCT x, 1 FROM unnest(v_workspaces) AS x
      WHERE x IS NOT NULL AND EXISTS (SELECT 1 FROM workspace w WHERE w.id = x)
      ON CONFLICT (workspace_id) DO UPDATE SET epoch = metric_snapshot_epoch.epoch + 1;
    END IF;
  ELSE
    FOR v_workspace_id IN
      SELECT DISTINCT x FROM unnest(v_workspaces) AS x WHERE x IS NOT NULL ORDER BY x
    LOOP
      FOR v_day IN
        SELECT DISTINCT d FROM unnest(v_days) AS d WHERE d IS NOT NULL ORDER BY d
      LOOP
        PERFORM taskdesk_snapshot_invalidate_day(v_workspace_id, v_day);
      END LOOP;
    END LOOP;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS metric_snapshot_activity_imported_created_insert ON activity;
--> statement-breakpoint
CREATE TRIGGER metric_snapshot_activity_imported_created_insert
BEFORE INSERT ON activity
FOR EACH ROW WHEN (NEW.verb = 'created' AND NEW.origin = 'imported')
EXECUTE FUNCTION taskdesk_invalidate_snapshot_fact_source();
--> statement-breakpoint
DROP TRIGGER IF EXISTS metric_snapshot_activity_imported_created_update ON activity;
--> statement-breakpoint
CREATE TRIGGER metric_snapshot_activity_imported_created_update
BEFORE UPDATE OF workspace_id, work_item_id, verb, origin, created_at ON activity
FOR EACH ROW WHEN ((OLD.verb = 'created' AND OLD.origin = 'imported') OR (NEW.verb = 'created' AND NEW.origin = 'imported'))
EXECUTE FUNCTION taskdesk_invalidate_snapshot_fact_source('workspace_id', 'work_item_id', 'verb', 'origin', 'created_at');
--> statement-breakpoint
DROP TRIGGER IF EXISTS metric_snapshot_activity_imported_created_delete ON activity;
--> statement-breakpoint
CREATE TRIGGER metric_snapshot_activity_imported_created_delete
BEFORE DELETE ON activity
FOR EACH ROW WHEN (OLD.verb = 'created' AND OLD.origin = 'imported')
EXECUTE FUNCTION taskdesk_invalidate_snapshot_fact_source();
