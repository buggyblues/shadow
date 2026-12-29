-- A physical allocation is keyed by the exact controller lease plus resource
-- version. During a rollout both versions and any draining box consume budget.
CREATE TABLE cloud_compute_allocations (
 token uuid NOT NULL,
 resource_id uuid NOT NULL,
 generation integer NOT NULL CHECK(generation>=0),
 daemon text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('application','sandbox')),
 cpu integer NOT NULL CHECK(cpu>0),
 memory_mib integer NOT NULL CHECK(memory_mib>0),
 disk_mib integer NOT NULL CHECK(disk_mib>0),
 expires_at timestamptz NOT NULL,
 PRIMARY KEY(token,resource_id,generation)
);
--> statement-breakpoint
CREATE INDEX cloud_compute_by_daemon ON cloud_compute_allocations(daemon,expires_at);
--> statement-breakpoint
CREATE INDEX cloud_compute_expiry ON cloud_compute_allocations(expires_at);
