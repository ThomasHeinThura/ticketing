CREATE INDEX IF NOT EXISTS activity_work_item_imported_created_idx
  ON activity (work_item_id, created_at)
  WHERE verb = 'created' AND origin = 'imported';
