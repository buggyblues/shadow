ALTER TABLE "sandbox_snapshots"
  ADD COLUMN "manifest" jsonb,
  ALTER COLUMN "files" DROP NOT NULL,
  ADD CONSTRAINT "sandbox_snapshot_storage" CHECK (("files" IS NULL) <> ("manifest" IS NULL));
