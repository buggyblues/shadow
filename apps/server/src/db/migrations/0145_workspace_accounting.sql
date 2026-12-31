-- The canonical history remains the snapshots and checkpoints. These counters
-- are derived from their rows, including writes by older workers and cascades.
-- Hold writers only during this one-time rebuild and trigger installation.
LOCK TABLE sandbox_snapshots, cloud_harness_checkpoints IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TABLE workspace_usage (
  user_id uuid PRIMARY KEY,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  objects bigint NOT NULL CHECK (objects >= 0),
  versions bigint NOT NULL CHECK (versions >= 0)
);
--> statement-breakpoint
CREATE TABLE workspace_object_refs (
  user_id uuid NOT NULL,
  sha256 text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  refs bigint NOT NULL CHECK (refs >= 0),
  stored_refs bigint NOT NULL CHECK (stored_refs BETWEEN 0 AND refs),
  PRIMARY KEY (user_id, sha256)
);
--> statement-breakpoint
-- A digest counts once per revision even if multiple paths share it.
-- Inline files cost quota but never pin a RustFS object by themselves.
CREATE FUNCTION workspace_revision_blobs(p_files jsonb, p_manifest jsonb)
RETURNS TABLE (sha256 text, bytes bigint)
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT DISTINCT item->>'sha256', (item->>'bytes')::bigint
  FROM jsonb_array_elements(p_manifest->'entries') AS item
  UNION ALL
  SELECT DISTINCT encode(sha256(convert_to(item->>'content','UTF8')),'hex'),
                  octet_length(item->>'content')::bigint
  FROM jsonb_array_elements(p_files) AS item
$$;
--> statement-breakpoint
WITH history AS (
  SELECT user_id, files, manifest FROM sandbox_snapshots
  UNION ALL SELECT user_id, NULL::jsonb, manifest FROM cloud_harness_checkpoints
)
INSERT INTO workspace_object_refs (user_id, sha256, bytes, refs, stored_refs)
SELECT h.user_id, b.sha256, b.bytes, count(*), count(h.manifest)
FROM history h CROSS JOIN LATERAL workspace_revision_blobs(h.files, h.manifest) b
GROUP BY h.user_id, b.sha256, b.bytes;
--> statement-breakpoint
WITH versions AS (
  SELECT user_id, count(*) AS n FROM sandbox_snapshots GROUP BY user_id
  UNION ALL SELECT user_id, count(*) FROM cloud_harness_checkpoints GROUP BY user_id
), totals AS (
  SELECT user_id, sum(bytes) AS bytes, count(*) AS objects FROM workspace_object_refs GROUP BY user_id
)
INSERT INTO workspace_usage (user_id, bytes, objects, versions)
SELECT v.user_id, coalesce(t.bytes,0), coalesce(t.objects,0), sum(v.n)
FROM versions v LEFT JOIN totals t USING (user_id)
GROUP BY v.user_id, t.bytes, t.objects;
--> statement-breakpoint
CREATE FUNCTION account_workspace_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  old_files jsonb;
  new_files jsonb;
  removed text[];
  removed_bytes bigint;
  missing bigint;
BEGIN
  IF TG_TABLE_NAME = 'sandbox_snapshots' THEN
    IF TG_OP <> 'INSERT' THEN old_files := OLD.files; END IF;
    IF TG_OP <> 'DELETE' THEN new_files := NEW.files; END IF;
  END IF;
  -- Checkpoint heartbeats may update the ticket without changing any content.
  IF TG_OP = 'UPDATE' AND OLD.user_id = NEW.user_id
    AND OLD.manifest IS NOT DISTINCT FROM NEW.manifest
    AND old_files IS NOT DISTINCT FROM new_files THEN RETURN NULL; END IF;

  IF TG_OP <> 'INSERT' THEN
    WITH blobs AS (
      SELECT * FROM workspace_revision_blobs(old_files, OLD.manifest)
    ), changed AS (
      UPDATE workspace_object_refs r
      SET refs = r.refs - 1, stored_refs = r.stored_refs - (OLD.manifest IS NOT NULL)::int
      FROM blobs b
      WHERE r.user_id = OLD.user_id AND r.sha256 = b.sha256 AND r.bytes = b.bytes
      RETURNING r.sha256, r.bytes, r.refs
    )
    SELECT array_agg(c.sha256) FILTER (WHERE c.refs = 0),
           coalesce(sum(c.bytes) FILTER (WHERE c.refs = 0),0),
           count(*) - count(c.sha256)
    INTO removed, removed_bytes, missing
    FROM blobs b LEFT JOIN changed c USING (sha256);
    IF missing <> 0 THEN RAISE EXCEPTION 'Missing workspace object reference'; END IF;
    IF removed IS NOT NULL THEN
      DELETE FROM workspace_object_refs
      WHERE user_id = OLD.user_id AND sha256 = ANY(removed) AND refs = 0;
    END IF;
    UPDATE workspace_usage
    SET bytes = bytes - removed_bytes, objects = objects - coalesce(cardinality(removed),0),
        versions = versions - 1
    WHERE user_id = OLD.user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing workspace usage'; END IF;
    DELETE FROM workspace_usage WHERE user_id = OLD.user_id AND versions = 0;
  END IF;

  IF TG_OP <> 'DELETE' THEN
    WITH changed AS (
      INSERT INTO workspace_object_refs AS r (user_id, sha256, bytes, refs, stored_refs)
      SELECT NEW.user_id, b.sha256, b.bytes, 1, (NEW.manifest IS NOT NULL)::int
      FROM workspace_revision_blobs(new_files, NEW.manifest) b ORDER BY b.sha256
      ON CONFLICT (user_id, sha256) DO UPDATE
      SET refs = r.refs + 1, stored_refs = r.stored_refs + excluded.stored_refs,
          -- Fail closed on inconsistent content metadata.
          bytes = CASE WHEN r.bytes = excluded.bytes THEN r.bytes END
      RETURNING r.bytes, r.refs
    )
    INSERT INTO workspace_usage AS u (user_id, bytes, objects, versions)
    SELECT NEW.user_id, coalesce(sum(bytes),0), count(*), 1
    FROM changed WHERE refs = 1
    ON CONFLICT (user_id) DO UPDATE
    SET bytes = u.bytes + excluded.bytes, objects = u.objects + excluded.objects,
        versions = u.versions + 1;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER workspace_snapshot_accounting
AFTER INSERT OR DELETE OR UPDATE OF user_id, files, manifest ON sandbox_snapshots
FOR EACH ROW EXECUTE FUNCTION account_workspace_revision();
--> statement-breakpoint
CREATE TRIGGER workspace_checkpoint_accounting
AFTER INSERT OR DELETE OR UPDATE OF user_id, manifest ON cloud_harness_checkpoints
FOR EACH ROW EXECUTE FUNCTION account_workspace_revision();
--> statement-breakpoint
CREATE INDEX sandbox_workspace_heads ON sandbox_snapshots (user_id, workspace_id, revision DESC);
--> statement-breakpoint
CREATE INDEX harness_checkpoint_recent ON cloud_harness_checkpoints (user_id, hosting_id, created_at DESC, revision DESC);
--> statement-breakpoint
CREATE INDEX cloud_hostings_page ON cloud_hostings (user_id, created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX sandbox_workspace_jobs ON cloud_sandbox_jobs (user_id, lower(workspace->>'workspaceId'), created_at DESC, id)
  WHERE workspace IS NOT NULL;
--> statement-breakpoint
CREATE TABLE workspace_gc_status (
  bucket text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('dry-run','apply')),
  last_attempt_at timestamptz NOT NULL,
  last_success_at timestamptz,
  outcome text NOT NULL CHECK (outcome IN ('ok','failed')),
  revisions integer NOT NULL,
  objects integer NOT NULL,
  PRIMARY KEY (bucket, mode)
);
