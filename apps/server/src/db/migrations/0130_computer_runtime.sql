ALTER TABLE cloud_hostings
 ADD COLUMN cpu integer NOT NULL DEFAULT 2 CHECK (cpu BETWEEN 1 AND 16),
 ADD COLUMN memory_mib integer NOT NULL DEFAULT 1536 CHECK (memory_mib BETWEEN 1536 AND 65536),
 ADD COLUMN disk_mib integer NOT NULL DEFAULT 0 CHECK (disk_mib = 0 OR disk_mib BETWEEN 512 AND memory_mib - 768),
 ADD COLUMN idle_minutes integer NOT NULL DEFAULT 0 CHECK (idle_minutes BETWEEN 0 AND 10080),
 ADD COLUMN last_active_at timestamptz,
 ADD COLUMN sleeping boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE cloud_hostings SET disk_mib=512 WHERE id IN (SELECT hosting_id FROM cloud_computers);
--> statement-breakpoint
ALTER TABLE cloud_harness_nodes
 ADD COLUMN cpu integer NOT NULL DEFAULT 0 CHECK(cpu>=0),
 ADD COLUMN memory_mib integer NOT NULL DEFAULT 0 CHECK(memory_mib>=0),
 ADD COLUMN disk_mib integer NOT NULL DEFAULT 0 CHECK(disk_mib>=0);
--> statement-breakpoint
ALTER TABLE cloud_computers ADD COLUMN destroyed_at timestamptz,
 DROP CONSTRAINT computer_workspace_unique;
--> statement-breakpoint
CREATE UNIQUE INDEX computer_workspace_unique ON cloud_computers(user_id,workspace_id) WHERE destroyed_at IS NULL;
