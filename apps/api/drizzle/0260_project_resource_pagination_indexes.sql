CREATE INDEX "document_link_project_id_id_idx" ON "document_link" USING btree ("project_id","id");--> statement-breakpoint
CREATE INDEX "prerequisite_project_id_id_idx" ON "prerequisite" USING btree ("project_id","id");--> statement-breakpoint
CREATE INDEX "stakeholder_project_id_id_idx" ON "stakeholder" USING btree ("project_id","id");