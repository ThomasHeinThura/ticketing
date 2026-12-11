DO $$
DECLARE
  rec RECORD;
  current_active_version_id text;
  active_count integer;
  transition_count integer;
  has_customized boolean;
  covered_count integer;
  distinct_pair_count integer;
  has_self_or_dups boolean;
  missing_count integer;
  next_num integer;
  v_id text;
  reopen_from_id text;
  reopen_to_id text;
BEGIN
  FOR rec IN
    SELECT w.id AS workflow_id, w.workspace_id
    FROM workflow w
    WHERE w.key = 'default'
      AND w.id = 'default-workflow-' || encode(sha256(convert_to(w.workspace_id, 'UTF8')), 'hex')
      AND w.active_version_id IS NOT NULL
    ORDER BY w.id
  LOOP
    PERFORM 1
    FROM workspace ws
    WHERE ws.id = rec.workspace_id
    FOR UPDATE;

    SELECT w.active_version_id
    INTO current_active_version_id
    FROM workflow w
    WHERE w.id = rec.workflow_id
    FOR UPDATE;

    IF current_active_version_id IS NULL THEN
      CONTINUE;
    END IF;

    SELECT COUNT(*)
    INTO active_count
    FROM state_template st
    WHERE st.workspace_id = rec.workspace_id
      AND st.archived_at IS NULL;

    IF active_count < 2 THEN
      CONTINUE;
    END IF;

    SELECT
      COUNT(*),
      COALESCE(BOOL_OR(
        wt.from_state_template_id IS NULL
        OR wt.role_id IS NOT NULL
        OR wt.note_policy <> 'none'
        OR wt.note_visibility <> 'internal'
        OR wt.requires_approval = true
        OR wt.approval_policy IS NOT NULL
        OR wt.requires_cab = true
        OR wt.guards <> '[]'::jsonb
        OR wt.effects <> '[]'::jsonb
      ), false),
      COALESCE(BOOL_OR(wt.from_state_template_id = wt.to_state_template_id), false)
    INTO transition_count, has_customized, has_self_or_dups
    FROM workflow_transition wt
    WHERE wt.version_id = current_active_version_id;

    IF transition_count = 0 OR has_customized OR has_self_or_dups THEN
      CONTINUE;
    END IF;

    SELECT COUNT(DISTINCT tid)
    INTO covered_count
    FROM (
      SELECT wt.from_state_template_id AS tid
      FROM workflow_transition wt
      WHERE wt.version_id = current_active_version_id
      UNION
      SELECT wt.to_state_template_id AS tid
      FROM workflow_transition wt
      WHERE wt.version_id = current_active_version_id
    ) covered;

    SELECT COUNT(*)
    INTO distinct_pair_count
    FROM (
      SELECT DISTINCT wt.from_state_template_id, wt.to_state_template_id
      FROM workflow_transition wt
      WHERE wt.version_id = current_active_version_id
    ) pairs;

    IF covered_count < 2
      OR distinct_pair_count <> transition_count
      OR transition_count <> covered_count * (covered_count - 1)
    THEN
      CONTINUE;
    END IF;

    SELECT COUNT(*)
    INTO missing_count
    FROM state_template f
    CROSS JOIN state_template t
    WHERE f.workspace_id = rec.workspace_id
      AND f.archived_at IS NULL
      AND t.workspace_id = rec.workspace_id
      AND t.archived_at IS NULL
      AND f.id <> t.id
      AND NOT EXISTS (
        SELECT 1
        FROM workflow_transition wt
        WHERE wt.version_id = current_active_version_id
          AND wt.from_state_template_id = f.id
          AND wt.to_state_template_id = t.id
      );

    IF missing_count = 0 THEN
      CONTINUE;
    END IF;

    SELECT COALESCE(MAX(wv.number), 0) + 1
    INTO next_num
    FROM workflow_version wv
    WHERE wv.workflow_id = rec.workflow_id;

    v_id := 'mig0248-' || md5(rec.workflow_id || ':' || next_num::text);

    SELECT st.id
    INTO reopen_from_id
    FROM state_template st
    WHERE st.workspace_id = rec.workspace_id
      AND st.archived_at IS NULL
      AND st."group" = 'completed'
    ORDER BY CASE WHEN st.key = 'done' THEN 0 ELSE 1 END, st.key ASC, st.id ASC
    LIMIT 1;

    SELECT st.id
    INTO reopen_to_id
    FROM state_template st
    WHERE st.workspace_id = rec.workspace_id
      AND st.archived_at IS NULL
      AND st."group" = 'unstarted'
    ORDER BY CASE WHEN st.key = 'to-do' THEN 0 ELSE 1 END, st.key ASC, st.id ASC
    LIMIT 1;

    INSERT INTO workflow_version (
      id,
      workflow_id,
      number,
      published_at,
      published_by
    ) VALUES (
      v_id,
      rec.workflow_id,
      next_num,
      clock_timestamp() AT TIME ZONE 'UTC',
      NULL
    );

    INSERT INTO workflow_transition (
      id,
      version_id,
      from_state_template_id,
      to_state_template_id,
      role_id,
      note_policy,
      note_visibility,
      requires_approval,
      approval_policy,
      requires_cab,
      is_reopen,
      guards,
      effects
    )
    SELECT
      'mig0248-tr-' || md5(v_id || ':' || f.id || ':' || t.id),
      v_id,
      f.id,
      t.id,
      NULL,
      'none',
      'internal',
      false,
      NULL,
      false,
      COALESCE(f.id = reopen_from_id AND t.id = reopen_to_id, false),
      '[]'::jsonb,
      '[]'::jsonb
    FROM state_template f
    CROSS JOIN state_template t
    WHERE f.workspace_id = rec.workspace_id
      AND f.archived_at IS NULL
      AND t.workspace_id = rec.workspace_id
      AND t.archived_at IS NULL
      AND f.id <> t.id;

    UPDATE workflow
    SET active_version_id = v_id,
        updated_at = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE id = rec.workflow_id;
  END LOOP;
END $$;
