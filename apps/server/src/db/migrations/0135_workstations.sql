-- Interactive machines and background agents share immutable snapshots, never a process lease.
CREATE TABLE cloud_workstations (
 computer_id uuid PRIMARY KEY REFERENCES cloud_computers(id) ON DELETE CASCADE,
 generation integer NOT NULL DEFAULT 1 CHECK (generation>0),
 desired text NOT NULL CHECK (desired IN ('running','sleeping','stopped')),
 phase text NOT NULL CHECK (phase IN ('starting','ready','draining','stopped','failed')),
 cpu integer NOT NULL CHECK (cpu BETWEEN 1 AND 16),
 memory_mib integer NOT NULL CHECK (memory_mib BETWEEN 1536 AND 65536),
 disk_mib integer NOT NULL CHECK (disk_mib BETWEEN 512 AND memory_mib - 768),
 idle_minutes integer NOT NULL CHECK (idle_minutes BETWEEN 0 AND 10080),
 daemon text,
 token uuid UNIQUE,
 epoch integer,
 expires_at timestamptz,
 last_active_at timestamptz,
 last_sync_at timestamptz,
 issue text CHECK (issue IN ('start_failed','save_failed','lease_lost')),
 next_check timestamptz NOT NULL DEFAULT now(),
 CHECK ((daemon IS NULL AND token IS NULL AND epoch IS NULL AND expires_at IS NULL) OR
        (daemon IS NOT NULL AND token IS NOT NULL AND epoch IS NOT NULL AND expires_at IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX workstation_placement ON cloud_workstations (next_check, expires_at) WHERE desired='running';
--> statement-breakpoint
CREATE INDEX workstation_reservations ON cloud_workstations (daemon, expires_at);
--> statement-breakpoint
CREATE TABLE cloud_access_nodes (
 daemon text PRIMARY KEY,
 users_allowed jsonb NOT NULL,
 slots integer NOT NULL CHECK (slots>0),
 cpu integer NOT NULL CHECK (cpu>0),
 memory_mib integer NOT NULL CHECK (memory_mib>0),
 disk_mib integer NOT NULL CHECK (disk_mib>0),
 expires_at timestamptz NOT NULL
);
