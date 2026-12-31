-- Administrator-approved defaults for new personal interactive workstations.
-- A plan does not grant access and does not change any existing computer.
CREATE TABLE cloud_drive_plans (
  user_id uuid PRIMARY KEY,
  capacity_mib integer NOT NULL CHECK (capacity_mib BETWEEN 16 AND 65536),
  max_entries integer NOT NULL CHECK (max_entries BETWEEN 64 AND 2000000),
  max_drives integer NOT NULL CHECK (max_drives BETWEEN 1 AND 1024)
);
--> statement-breakpoint
ALTER TABLE cloud_access_nodes
  ADD COLUMN drive_budget_mib bigint NOT NULL DEFAULT 0 CHECK (drive_budget_mib>=0),
  ADD COLUMN drive_free_mib bigint NOT NULL DEFAULT 0 CHECK (drive_free_mib>=0);
--> statement-breakpoint
ALTER TABLE cloud_computer_drives
  ADD COLUMN pending boolean NOT NULL DEFAULT false,
  ALTER COLUMN wrapped_key DROP NOT NULL,
  ADD CONSTRAINT drive_init_state CHECK (
    (pending AND wrapped_key IS NULL AND checkpoint=0 AND synced_at IS NULL
      AND logical_bytes=0 AND physical_bytes=0 AND entries=1)
    OR (NOT pending AND wrapped_key IS NOT NULL)
  );
--> statement-breakpoint
CREATE INDEX cloud_drive_owner ON cloud_computer_drives(user_id);
--> statement-breakpoint
CREATE FUNCTION drive_no_reset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT OLD.pending AND NEW.pending THEN
    RAISE EXCEPTION 'Cannot reinitialize an existing drive';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER drive_no_reset BEFORE UPDATE OF pending ON cloud_computer_drives
FOR EACH ROW EXECUTE FUNCTION drive_no_reset();
