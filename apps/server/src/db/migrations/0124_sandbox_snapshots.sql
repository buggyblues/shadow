CREATE TABLE "sandbox_snapshots" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "workspace_id" uuid NOT NULL,
  "revision" integer NOT NULL CHECK ("revision" > 0),
  "name" text NOT NULL,
  "files" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id", "workspace_id", "revision")
);
--> statement-breakpoint
ALTER TABLE "cloud_sandbox_jobs" ADD COLUMN "workspace" jsonb,
  ADD COLUMN "write_status" text;
