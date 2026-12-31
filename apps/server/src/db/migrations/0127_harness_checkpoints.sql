CREATE TABLE "cloud_harness_checkpoints" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "hosting_id" uuid NOT NULL,
  "identity" text NOT NULL,
  "revision" integer NOT NULL CHECK (revision > 0),
  "ticket" uuid NOT NULL,
  "daemon" text NOT NULL,
  "volume" text NOT NULL,
  "runtime_owner" uuid,
  "manifest" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id", "hosting_id", "identity", "revision")
);
