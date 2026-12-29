-- The workspace is the sole source of shared project files. A checkpoint
-- restores the private worker profile only. Stop if a live workspace still
-- needs an explicit data import rather than selecting one snapshot at random.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM cloud_harness_checkpoints WHERE import_project) THEN
   RAISE EXCEPTION 'Unresolved shared workspace import';
 END IF;
END $$;
--> statement-breakpoint
ALTER TABLE cloud_harness_checkpoints DROP COLUMN import_project;
