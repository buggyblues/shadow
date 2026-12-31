CREATE TABLE project_bookmarks (
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 saved_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,message_id)
);
--> statement-breakpoint
CREATE TABLE project_channel_mutes (
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
 PRIMARY KEY(user_id,channel_id)
);
