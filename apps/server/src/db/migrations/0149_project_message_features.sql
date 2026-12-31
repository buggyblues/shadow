-- One root per conversation branch. The root message itself has a null
-- pointer. Existing replies can only point to an earlier message in the
-- same channel. A withdrawn parent stays in the branch as a tombstone.
ALTER TABLE messages ADD COLUMN project_thread_root_id uuid;
--> statement-breakpoint
CREATE INDEX messages_project_replies ON messages(channel_id,reply_to_id)
 WHERE project_position IS NOT NULL AND reply_to_id IS NOT NULL;
--> statement-breakpoint
WITH RECURSIVE replies(id,channel_id,position,root) AS (
 SELECT id,channel_id,project_position,id FROM messages
 WHERE project_position IS NOT NULL AND reply_to_id IS NULL
 UNION ALL
 SELECT m.id,m.channel_id,m.project_position,r.root
 FROM replies r JOIN messages m ON m.channel_id=r.channel_id
   AND m.reply_to_id=r.id AND m.project_position>r.position
)
UPDATE messages m SET project_thread_root_id=r.root FROM replies r
 WHERE m.id=r.id AND r.root<>r.id;
--> statement-breakpoint
CREATE INDEX messages_project_thread ON messages(channel_id,project_thread_root_id,project_position)
 WHERE project_thread_root_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX messages_project_pins ON messages(channel_id,project_position)
 WHERE project_position IS NOT NULL AND is_pinned AND project_deleted_at IS NULL;
--> statement-breakpoint
-- An attachment is a reference to the sender's content-addressed object.
-- Nothing here creates a workspace or grants another user workspace access.
CREATE TABLE project_attachment_objects (
 attachment_id uuid PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 manifest jsonb NOT NULL CHECK (jsonb_array_length(manifest->'entries')=1)
);
--> statement-breakpoint
CREATE INDEX project_attachment_owner ON project_attachment_objects(user_id);
--> statement-breakpoint
CREATE TRIGGER project_attachment_accounting
AFTER INSERT OR DELETE OR UPDATE OF user_id, manifest ON project_attachment_objects
FOR EACH ROW EXECUTE FUNCTION account_workspace_revision();
