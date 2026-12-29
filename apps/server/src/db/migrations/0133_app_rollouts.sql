ALTER TABLE cloud_computers
 ADD COLUMN app_active jsonb,
 ADD COLUMN app_history jsonb NOT NULL DEFAULT '[]',
 ADD COLUMN app_logs jsonb NOT NULL DEFAULT '[]',
 ADD COLUMN app_node text,
 ADD COLUMN app_token uuid,
 ADD COLUMN app_until timestamptz,
 ADD COLUMN app_failed integer;
--> statement-breakpoint
UPDATE cloud_computers SET app_active = app || jsonb_build_object('generation',app_generation),
 app_heartbeat = NULL WHERE app IS NOT NULL AND app_heartbeat IS NOT NULL;
--> statement-breakpoint
CREATE INDEX computer_app_node ON cloud_computers (app_node,app_until) WHERE app IS NOT NULL;
