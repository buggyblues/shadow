ALTER TABLE cloud_sandbox_jobs ADD COLUMN cleanup_requested_at timestamptz;
--> statement-breakpoint
CREATE INDEX sandbox_job_expiry ON cloud_sandbox_jobs(lease_until) WHERE status = 'running';
--> statement-breakpoint
CREATE INDEX sandbox_job_cleanup ON cloud_sandbox_jobs(runner, cleanup_requested_at) WHERE cleanup_requested_at IS NOT NULL;
