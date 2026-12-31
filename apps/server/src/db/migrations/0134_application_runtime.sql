ALTER TABLE cloud_computers
 ADD COLUMN app_env jsonb,
 ADD COLUMN app_active_env jsonb,
 ADD COLUMN app_alias text,
 ADD COLUMN app_alias_token text,
 ADD COLUMN app_alias_until timestamptz,
 ADD CONSTRAINT app_alias_complete CHECK (
 (app_alias IS NULL AND app_alias_token IS NULL AND app_alias_until IS NULL)
 OR (app IS NOT NULL AND app_alias IS NOT NULL AND app_alias_token IS NOT NULL)
 );
--> statement-breakpoint
CREATE UNIQUE INDEX computer_verified_alias ON cloud_computers (app_alias) WHERE app_alias_until IS NOT NULL;
