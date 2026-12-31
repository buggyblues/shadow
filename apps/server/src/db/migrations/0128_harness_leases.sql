CREATE TABLE cloud_harness_nodes (
 daemon text PRIMARY KEY,
 slots integer NOT NULL CHECK (slots BETWEEN 1 AND 128),
 offers jsonb NOT NULL,
 expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE cloud_harness_leases (
 hosting_id uuid PRIMARY KEY REFERENCES cloud_hostings(id) ON DELETE CASCADE,
 daemon text NOT NULL,
 token uuid NOT NULL UNIQUE,
 identity text NOT NULL,
 expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX cloud_harness_leases_daemon ON cloud_harness_leases (daemon,expires_at);
