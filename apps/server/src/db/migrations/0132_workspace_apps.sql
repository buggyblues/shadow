ALTER TABLE cloud_computers ADD COLUMN app jsonb,
 ADD COLUMN app_generation integer NOT NULL DEFAULT 0,
 ADD COLUMN app_heartbeat timestamptz,
 ADD CONSTRAINT computer_app_owner CHECK (app IS NULL OR (workspace_id IS NOT NULL AND destroyed_at IS NULL));
--> statement-breakpoint
ALTER TABLE cloud_harness_leases ADD COLUMN workspace_revision integer;
--> statement-breakpoint
CREATE INDEX computer_published_apps ON cloud_computers (id) WHERE app IS NOT NULL;
--> statement-breakpoint
ALTER TABLE cloud_harness_checkpoints ADD COLUMN import_project boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE cloud_harness_checkpoints p SET import_project = true
WHERE EXISTS (SELECT 1 FROM cloud_computers c WHERE c.hosting_id = p.hosting_id
AND c.user_id = p.user_id AND c.workspace_id IS NOT NULL);
