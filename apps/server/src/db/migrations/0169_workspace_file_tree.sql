-- Only empty directories and recovery references. File bytes stay in immutable revisions.
ALTER TABLE sandbox_snapshots ADD COLUMN file_tree jsonb;
--> statement-breakpoint
ALTER TABLE sandbox_snapshots ADD CONSTRAINT sandbox_file_tree_size
  CHECK (file_tree IS NULL OR (jsonb_typeof(file_tree) = 'object'
    AND octet_length(file_tree::text) <= 1048576));
