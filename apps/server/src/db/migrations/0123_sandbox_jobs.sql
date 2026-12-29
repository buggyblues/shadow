CREATE TABLE "cloud_sandbox_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "request_key" text NOT NULL,
  "digest" text NOT NULL,
  "task" text NOT NULL,
  "input" text,
  "timeout_seconds" integer NOT NULL CHECK ("timeout_seconds" BETWEEN 1 AND 300),
  "status" text DEFAULT 'queued' NOT NULL,
  "runner" text,
  "lease" uuid,
  "lease_until" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "started_at" timestamptz,
  "deadline_at" timestamptz,
  "cancel_requested_at" timestamptz,
  "completed_at" timestamptz,
  "artifact" jsonb,
  CONSTRAINT "sandbox_job_request" UNIQUE ("user_id", "request_key")
);
--> statement-breakpoint
CREATE INDEX "sandbox_job_queue" ON "cloud_sandbox_jobs" ("status", "created_at");
--> statement-breakpoint
CREATE INDEX "sandbox_job_recovery" ON "cloud_sandbox_jobs" ("runner", "lease_until");
