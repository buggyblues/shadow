-- A receipt is local to its author. Retain the digest after deletion so
-- delayed clients cannot re-create a removed message with the original key.
CREATE TABLE message_submissions (
  author_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id uuid NOT NULL,
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  request_hash varchar(64) NOT NULL,
  message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(author_id,client_id)
);
--> statement-breakpoint
CREATE INDEX message_submissions_channel ON message_submissions(channel_id);
--> statement-breakpoint
CREATE UNIQUE INDEX message_submissions_message ON message_submissions(message_id);
