CREATE TABLE "cloud_hostings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "name" text NOT NULL,
  "desired" text NOT NULL DEFAULT 'stopped',
  "revision" integer NOT NULL DEFAULT 1,
  "generation" integer NOT NULL DEFAULT 1,
  "daemon" text,
  "phase" text NOT NULL DEFAULT 'stopped',
  "observed_revision" integer,
  "observed_generation" integer,
  "heartbeat_at" timestamptz,
  "failures" integer NOT NULL DEFAULT 0,
  "next_check" timestamptz NOT NULL DEFAULT now(),
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX "cloud_hostings_owner" ON "cloud_hostings" ("user_id");
--> statement-breakpoint
CREATE INDEX "cloud_hostings_check" ON "cloud_hostings" ("next_check");
--> statement-breakpoint
CREATE TABLE "cloud_hosting_revisions" (
  "hosting_id" uuid NOT NULL REFERENCES "cloud_hostings"("id") ON DELETE CASCADE,
  "revision" integer NOT NULL,
  "release" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("hosting_id","revision")
);
--> statement-breakpoint
CREATE TABLE "cloud_hosting_operations" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "request_key" text NOT NULL,
  "id" uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  "digest" text NOT NULL,
  "hosting_id" uuid NOT NULL REFERENCES "cloud_hostings"("id") ON DELETE CASCADE,
  "generation" integer NOT NULL,
  "revision" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id","request_key")
);
