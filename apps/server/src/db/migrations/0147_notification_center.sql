-- This is a new inbox. It neither imports legacy rows nor owns channel read
-- receipts, canvas decisions, agent actions or any other resource lifecycle.
CREATE TABLE notification_inboxes (
  recipient_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_position bigint NOT NULL CHECK(last_position>0)
);
--> statement-breakpoint
CREATE TABLE notification_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  position bigint NOT NULL CHECK(position>0),
  kind text NOT NULL CONSTRAINT notification_entries_kind_check CHECK(kind IN (
    'project.reply','project.mention','creator.followed','note.liked',
    'note.rated','note.commented','comment.replied'
  )),
  resource_id text NOT NULL CHECK(length(resource_id) BETWEEN 1 AND 160),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  read_at timestamptz,
  CHECK(actor_id<>recipient_id),
  UNIQUE(recipient_id, position),
  UNIQUE(recipient_id, kind, actor_id, resource_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX notification_single_message ON notification_entries(resource_id,recipient_id)
  WHERE kind IN ('project.reply','project.mention');
--> statement-breakpoint
CREATE INDEX notification_unread ON notification_entries(recipient_id,position)
  WHERE read_at IS NULL;
--> statement-breakpoint
-- Lock just this recipient before assigning a position. Sequences and wall
-- clocks cannot provide commit order across concurrent senders.
CREATE FUNCTION enqueue_notification_v1(recipient text, actor text, event_kind text, resource text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE
  ordinal bigint;
  result uuid;
BEGIN
  IF recipient=actor OR NOT EXISTS(SELECT 1 FROM platform_creators WHERE id=recipient)
     OR NOT EXISTS(SELECT 1 FROM platform_creators WHERE id=actor) THEN RETURN NULL; END IF;
  INSERT INTO notification_inboxes(recipient_id,last_position) VALUES(recipient::uuid,1)
    ON CONFLICT(recipient_id) DO UPDATE SET last_position=notification_inboxes.last_position+1
    RETURNING last_position INTO ordinal;
  INSERT INTO notification_entries(recipient_id,actor_id,position,kind,resource_id)
    VALUES(recipient::uuid,actor::uuid,ordinal,event_kind,resource)
    ON CONFLICT DO NOTHING RETURNING id INTO result;
  RETURN result;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION enqueue_notification_v1(text,text,text,text) FROM PUBLIC;
--> statement-breakpoint
-- Source relations are resolved when the producer calls the function. The
-- creative schema is provisioned after the account service on a fresh site.
CREATE FUNCTION deliver_project_notification_v1(recipient text, actor text, event_kind text, message_key text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF recipient=actor OR event_kind NOT IN ('project.reply','project.mention') THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM messages m
    JOIN channels c ON c.id=m.channel_id AND c.kind::text='project' AND NOT c.is_archived
    JOIN studio_service_access_v1 a ON a.project_key=c.project_key AND a.actor_id=actor
    JOIN studio_service_access_v1 r ON r.project_key=c.project_key AND r.actor_id=recipient
    LEFT JOIN messages parent ON parent.channel_id=c.id AND parent.id=m.reply_to_id
      AND parent.project_request_id IS NOT NULL AND parent.project_deleted_at IS NULL
    WHERE m.id=message_key::uuid AND m.author_id::text=actor
      AND m.project_request_id IS NOT NULL AND m.project_deleted_at IS NULL
      AND CASE WHEN parent.author_id::text=recipient THEN event_kind='project.reply'
               ELSE event_kind='project.mention' AND recipient::uuid=ANY(m.project_mentions) END
  ) THEN RETURN NULL; END IF;
  RETURN enqueue_notification_v1(recipient,actor,event_kind,message_key::uuid::text);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION deliver_project_notification_v1(text,text,text,text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION deliver_community_notification_v1(recipient text, actor text, event_kind text, resource text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE
  valid boolean;
  delivered uuid;
BEGIN
  IF recipient=actor THEN RETURN NULL; END IF;
  IF event_kind='creator.followed' THEN
    SELECT resource=actor AND EXISTS(SELECT 1 FROM community_follows
      WHERE follower_id=actor AND creator_id=recipient) INTO valid;
  ELSIF event_kind IN ('note.liked','note.rated') THEN
    SELECT EXISTS(SELECT 1 FROM community_notes n
      WHERE n.id=resource AND n.author_id=recipient AND n.status='published' AND n.deleted_at IS NULL
      AND CASE WHEN event_kind='note.liked' THEN EXISTS(
        SELECT 1 FROM community_likes x WHERE x.note_id=n.id AND x.user_id=actor)
      ELSE EXISTS(SELECT 1 FROM community_ratings x WHERE x.note_id=n.id AND x.user_id=actor) END)
    INTO valid;
  ELSIF event_kind IN ('note.commented','comment.replied') THEN
    SELECT EXISTS(SELECT 1 FROM community_comments c JOIN community_notes n ON n.id=c.note_id
      LEFT JOIN community_comments parent ON parent.id=c.parent_id AND parent.note_id=n.id
      WHERE c.id=resource AND c.author_id=actor AND NOT c.deleted
        AND n.status='published' AND n.deleted_at IS NULL
        AND ((event_kind='note.commented' AND c.parent_id IS NULL AND n.author_id=recipient)
          OR (event_kind='comment.replied' AND NOT parent.deleted
            AND recipient IN (n.author_id,parent.author_id))))
    INTO valid;
  END IF;
  IF valid IS NOT TRUE THEN RETURN NULL; END IF;
  delivered:=enqueue_notification_v1(recipient,actor,event_kind,resource);
  -- Reapplying an undone action can make the original entry visible again.
  -- Keep its read status and position instead of bumping it to the front.
  IF delivered IS NULL AND event_kind IN ('creator.followed','note.liked','note.rated')
      AND EXISTS(SELECT 1 FROM platform_creators WHERE id=actor) THEN
    PERFORM signal_notification_recipient_v1(recipient);
  END IF;
  RETURN delivered;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION deliver_community_notification_v1(text,text,text,text) FROM PUBLIC;
--> statement-breakpoint
-- Resource and membership changes can also invalidate an existing list.
-- Send one private hint on commit, without an ID, count, link or content.
CREATE FUNCTION signal_notification_recipient_v1(recipient text) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM platform_creators WHERE id=recipient) THEN RETURN; END IF;
  PERFORM pg_notify(
    'notification_'||left(encode(sha256(convert_to(current_schema(),'UTF8')),'hex'),40),
    encode(sha256(convert_to(recipient,'UTF8')),'hex')
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION signal_notification_recipient_v1(text) FROM PUBLIC;
--> statement-breakpoint
-- A read-all or a bulk removal may touch many entries. Resolve each account
-- only once per statement. PostgreSQL coalesces matching hints per transaction.
CREATE FUNCTION signal_notification_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  PERFORM signal_notification_recipient_v1(recipient_id::text)
    FROM (SELECT DISTINCT recipient_id FROM changed_entries) recipients;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION signal_notification_v1() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER notification_inserted AFTER INSERT ON notification_entries
  REFERENCING NEW TABLE AS changed_entries FOR EACH STATEMENT EXECUTE FUNCTION signal_notification_v1();
--> statement-breakpoint
CREATE TRIGGER notification_updated AFTER UPDATE ON notification_entries
  REFERENCING NEW TABLE AS changed_entries FOR EACH STATEMENT EXECUTE FUNCTION signal_notification_v1();
--> statement-breakpoint
CREATE TRIGGER notification_removed AFTER DELETE ON notification_entries
  REFERENCING OLD TABLE AS changed_entries FOR EACH STATEMENT EXECUTE FUNCTION signal_notification_v1();
