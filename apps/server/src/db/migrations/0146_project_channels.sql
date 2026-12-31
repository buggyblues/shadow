-- Maintenance release. Stop all account API instances before this migration.
-- A pre-0146 reader selects all channels by project_key, and cannot be allowed
-- to serve requests again after the first additional channel is created.
ALTER TABLE channels ADD COLUMN project_channel_key text;
--> statement-breakpoint
-- 0144 may have just installed the enum in this transaction. Its scope check
-- makes project_key IS NOT NULL equivalent without using the new enum value.
UPDATE channels SET project_channel_key='general', name='general' WHERE project_key IS NOT NULL;
--> statement-breakpoint
ALTER TABLE channels
 DROP CONSTRAINT channels_project_key_key,
 ADD CONSTRAINT channels_project_channel_unique UNIQUE (project_key,project_channel_key),
 ADD CONSTRAINT channels_project_channel_check CHECK (
   (project_key IS NOT NULL AND project_channel_key IS NOT NULL
      AND project_channel_key IN ('general',id::text))
   OR (project_key IS NULL AND project_channel_key IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX channels_project_active_name ON channels(project_key,lower(btrim(name)))
 WHERE project_key IS NOT NULL AND NOT is_archived;
--> statement-breakpoint
-- Assign a stable per-channel order once. New writers serialize on the channel
-- row, so a receipt never swallows a later commit even when wall clocks move.
ALTER TABLE messages
 ADD COLUMN project_position bigint,
 ADD COLUMN project_revision integer NOT NULL DEFAULT 1 CHECK(project_revision>0),
 ADD COLUMN project_deleted_at timestamptz,
 ADD COLUMN project_mentions uuid[] NOT NULL DEFAULT '{}',
 ADD COLUMN project_input_hash text,
 ADD COLUMN project_reference jsonb;
--> statement-breakpoint
WITH ordered AS (
 SELECT id,row_number() OVER (PARTITION BY channel_id ORDER BY created_at,id) AS ordinal
 FROM messages WHERE project_request_id IS NOT NULL
)
UPDATE messages m SET project_position=ordered.ordinal FROM ordered WHERE ordered.id=m.id;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_project_position_check
 CHECK ((project_request_id IS NULL) = (project_position IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX messages_project_position ON messages(channel_id,project_position)
 WHERE project_position IS NOT NULL;
--> statement-breakpoint
-- A recipient starts immediately before their first incoming message.
-- There is no replay of previous history into unread counts or the inbox.
CREATE TABLE project_channel_reads (
 channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 through_position bigint NOT NULL CHECK (through_position>=0),
 PRIMARY KEY (channel_id,user_id)
);
