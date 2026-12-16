-- project:self_assign_lead is held by owner, admin and manager. Backfill it in place on
-- the system workspace rows, but only where the row still carries an uncustomized list: a
-- declared-array row or an expanded-closure row (role-service writes expanded closures on
-- save, and 0236 appended organisation:manage unsorted, so this tests set equivalence, not
-- literal equality). Customized admin/manager rows stay disabled until an administrator
-- opts in; lead, member, viewer, custom and project roles are untouched.
UPDATE "role"
SET "capabilities" = "capabilities" || '["project:self_assign_lead"]'::jsonb, "updated_at" = now()
WHERE "scope" = 'workspace'
  AND "is_system" = true
  AND "key" IN ('owner', 'admin', 'manager')
  AND NOT ("capabilities" ? 'project:self_assign_lead')
  AND (
    ("key" = 'owner' AND jsonb_typeof("capabilities") = 'array' AND jsonb_array_length("capabilities") > 0)
    OR (
      "key" = 'admin'
      AND jsonb_typeof("capabilities") = 'array'
      AND "capabilities" @> '["api_key:manage","approval:decide","approval:decide_cab","approval:request","approval:request_cab","attachment:create","attachment:delete_any","attachment:delete_own","automation:manage","budget:manage","budget:read","change:manage","comment:create","comment:create_internal","comment:delete_any","comment:delete_own","comment:update_any","comment:update_own","custom_field:manage","intake:triage","kb_article:publish","kb_article:read","kb_article:write","label:manage","member:invite","member:remove","organisation:manage","project:archive","project:create","project:delete","project:manage_members","project:manage_settings","project:read","project:update","release:manage","report:export","report:read","report:read_all","request_type:manage","request_type:read","saved_view:create","saved_view:read","saved_view:share","service:manage","service:read","sla_policy:manage","sla_policy:read","time_entry:create","time_entry:delete_any","time_entry:delete_own","time_entry:log_backdated","time_entry:manage_rates","time_entry:read_any","time_entry:update_any","time_entry:update_own","webhook:manage","work_item:assign","work_item:create","work_item:delete","work_item:escalate_priority","work_item:export","work_item:rank","work_item:read","work_item:set_priority","work_item:transition","work_item:update","workflow:manage","workflow:read","workspace:manage_members","workspace:manage_roles","workspace:manage_settings","workspace:read","workspace:update"]'::jsonb
      AND '["api_key:manage","approval:decide","approval:decide_cab","approval:request","approval:request_cab","attachment:create","attachment:delete_any","attachment:delete_own","automation:manage","budget:manage","budget:read","change:manage","comment:create","comment:create_internal","comment:delete_any","comment:delete_own","comment:update_any","comment:update_own","custom_field:manage","intake:triage","kb_article:publish","kb_article:read","kb_article:write","label:manage","member:invite","member:remove","organisation:manage","project:archive","project:create","project:delete","project:manage_members","project:manage_settings","project:read","project:update","release:manage","report:export","report:read","report:read_all","request_type:manage","request_type:read","saved_view:create","saved_view:read","saved_view:share","service:manage","service:read","sla_policy:manage","sla_policy:read","time_entry:create","time_entry:delete_any","time_entry:delete_own","time_entry:log_backdated","time_entry:manage_rates","time_entry:read_any","time_entry:update_any","time_entry:update_own","webhook:manage","work_item:assign","work_item:create","work_item:delete","work_item:escalate_priority","work_item:export","work_item:rank","work_item:read","work_item:set_priority","work_item:transition","work_item:update","workflow:manage","workflow:read","workspace:manage_members","workspace:manage_roles","workspace:manage_settings","workspace:read","workspace:update"]'::jsonb @> "capabilities"
    )
    OR (
      "key" = 'manager'
      AND jsonb_typeof("capabilities") = 'array'
      AND "capabilities" @> '["approval:decide","approval:request_cab","attachment:create","attachment:delete_any","attachment:delete_own","automation:manage","budget:manage","change:manage","comment:create","comment:create_internal","comment:delete_any","comment:delete_own","comment:update_any","comment:update_own","custom_field:manage","intake:triage","kb_article:publish","label:manage","member:invite","member:remove","organisation:manage","project:archive","project:create","project:manage_members","project:manage_settings","project:read","project:update","release:manage","report:export","report:read_all","request_type:manage","saved_view:create","saved_view:share","service:manage","sla_policy:manage","time_entry:create","time_entry:delete_any","time_entry:delete_own","time_entry:log_backdated","time_entry:manage_rates","time_entry:read_any","time_entry:update_any","time_entry:update_own","webhook:manage","work_item:assign","work_item:create","work_item:delete","work_item:escalate_priority","work_item:export","work_item:rank","work_item:read","work_item:set_priority","work_item:transition","work_item:update","workflow:manage","workspace:manage_members","workspace:manage_settings","workspace:read"]'::jsonb
      AND '["approval:decide","approval:request","approval:request_cab","attachment:create","attachment:delete_any","attachment:delete_own","automation:manage","budget:manage","budget:read","change:manage","comment:create","comment:create_internal","comment:delete_any","comment:delete_own","comment:update_any","comment:update_own","custom_field:manage","intake:triage","kb_article:publish","kb_article:read","kb_article:write","label:manage","member:invite","member:remove","organisation:manage","project:archive","project:create","project:manage_members","project:manage_settings","project:read","project:update","release:manage","report:export","report:read","report:read_all","request_type:manage","request_type:read","saved_view:create","saved_view:read","saved_view:share","service:manage","service:read","sla_policy:manage","sla_policy:read","time_entry:create","time_entry:delete_any","time_entry:delete_own","time_entry:log_backdated","time_entry:manage_rates","time_entry:read_any","time_entry:update_any","time_entry:update_own","webhook:manage","work_item:assign","work_item:create","work_item:delete","work_item:escalate_priority","work_item:export","work_item:rank","work_item:read","work_item:set_priority","work_item:transition","work_item:update","workflow:manage","workflow:read","workspace:manage_members","workspace:manage_settings","workspace:read"]'::jsonb @> "capabilities"
    )
  );--> statement-breakpoint
-- The stock project-lead description claimed the role manages settings; it does not. Update
-- only rows still carrying one of the two stock strings, leaving custom descriptions alone.
UPDATE "role"
SET "description" = 'Runs the project: manages members, assigns and triages work.',
    "updated_at" = now()
WHERE "scope" = 'project'
  AND "is_system" = true
  AND "key" = 'project-lead'
  AND "description" IN (
    'Runs the project: manages members and settings, assigns and triages work.',
    'Project-scope lead granted to the creator of a project (rbac.md built-in lead capabilities).'
  );
