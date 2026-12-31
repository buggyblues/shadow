-- Lock against writes by a previous server during the one-time repair.
-- Preserve every file ID and all historical workspace metadata, including
-- the original mapping, without exposing management notes in node flags.
CREATE TABLE workspace_recoveries (
  source_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  folder_id uuid NOT NULL,
  source_record jsonb NOT NULL,
  recovered_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
DO $$
DECLARE extra record; root_id uuid; folder_name text;
BEGIN
  LOCK TABLE workspaces,workspace_nodes IN SHARE ROW EXCLUSIVE MODE;
  FOR extra IN
    SELECT * FROM (
      SELECT first_value(w.id) OVER (PARTITION BY w.server_id ORDER BY w.created_at,w.id) AS target_id,
        w.id, to_jsonb(w) AS original FROM workspaces w
    ) grouped WHERE id <> target_id ORDER BY id
  LOOP
    root_id := gen_random_uuid();
    folder_name := 'Recovered-' || extra.id;
    WHILE EXISTS (SELECT 1 FROM workspace_nodes WHERE workspace_id=extra.target_id
                  AND (path='/'||folder_name OR starts_with(path,'/'||folder_name||'/'))) LOOP
      folder_name := 'Recovered-' || gen_random_uuid();
    END LOOP;
    INSERT INTO workspace_recoveries(source_id, workspace_id, folder_id, source_record)
      VALUES (extra.id,extra.target_id,root_id,extra.original);
    INSERT INTO workspace_nodes(id,workspace_id,kind,name,path)
      VALUES (root_id,extra.target_id,'dir',folder_name,'/'||folder_name);
    UPDATE workspace_nodes n SET workspace_id=extra.target_id,
      parent_id=coalesce(n.parent_id,root_id),
      path='/'||folder_name||CASE WHEN starts_with(n.path,'/') THEN n.path ELSE '/'||n.path END
      WHERE n.workspace_id=extra.id;
    DELETE FROM workspaces WHERE id=extra.id;
  END LOOP;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX workspaces_one_per_server ON workspaces(server_id);
--> statement-breakpoint
-- Proof for new bindings of standalone uploads. Attached messages, imported
-- history and private compute objects do not confer upload ownership.
CREATE TABLE media_upload_origins (
  content_ref text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX media_upload_origins_user ON media_upload_origins(user_id);
