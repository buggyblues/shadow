-- Preserve old job records. Expiry applies only to jobs admitted by the new API.
ALTER TABLE cloud_sandbox_jobs ADD COLUMN queue_until timestamptz,
  ADD COLUMN artifact_expires_at timestamptz,
  ADD COLUMN artifact_bytes integer NOT NULL DEFAULT 0 CHECK (artifact_bytes>=0);
--> statement-breakpoint
CREATE INDEX sandbox_job_pending ON cloud_sandbox_jobs(user_id,status)
  WHERE status IN ('queued','running') OR artifact_bytes>0;
--> statement-breakpoint
CREATE INDEX sandbox_job_stale ON cloud_sandbox_jobs(queue_until) WHERE status='queued';
--> statement-breakpoint
CREATE INDEX sandbox_job_results ON cloud_sandbox_jobs(artifact_expires_at) WHERE artifact_bytes>0;
