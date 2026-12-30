-- Allow published SLA policy versions to cascade away strictly during workspace deletion.
-- On live workspaces, sla_policy_version_guard() still rejects direct deletes, updates, and
-- non-draft inserts. Deletion of a published version succeeds only when all four hold:
--   1. transaction-local taskdesk.workspace_delete_id matches OLD.workspace_id,
--   2. the owning sla_policy row is already gone (cascade from DELETE FROM sla_policy),
--   3. no project rows remain in OLD.workspace_id, and
--   4. no work_item rows remain in OLD.workspace_id.
CREATE OR REPLACE FUNCTION sla_policy_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.effective_from IS NOT NULL THEN
    RAISE EXCEPTION 'SLA policy versions must be created as drafts';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.effective_from IS NOT NULL THEN
      IF nullif(current_setting('taskdesk.workspace_delete_id', true), '') = OLD.workspace_id
         AND NOT EXISTS (SELECT 1 FROM public.sla_policy WHERE id = OLD.policy_id)
         AND NOT EXISTS (SELECT 1 FROM public.project WHERE workspace_id = OLD.workspace_id)
         AND NOT EXISTS (SELECT 1 FROM public.work_item WHERE workspace_id = OLD.workspace_id) THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'Published SLA policy versions are immutable';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.effective_from IS NOT NULL THEN
    RAISE EXCEPTION 'Published SLA policy versions are immutable';
  END IF;
  IF NEW.effective_from IS NOT NULL AND
     (NEW.id, NEW.workspace_id, NEW.policy_id, NEW.number, NEW.calendar_id,
      NEW.at_risk_threshold_pct, NEW.created_at) IS DISTINCT FROM
     (OLD.id, OLD.workspace_id, OLD.policy_id, OLD.number, OLD.calendar_id,
      OLD.at_risk_threshold_pct, OLD.created_at) THEN
    RAISE EXCEPTION 'Publishing cannot alter an SLA policy version';
  END IF;
  RETURN NEW;
END;
$$;
