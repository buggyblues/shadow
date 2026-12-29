-- Only the inbox owns notification state. Domain records and channel read
-- receipts remain in place. Nothing is imported from the former delivery queue.
ALTER TABLE notification_entries DROP CONSTRAINT notification_entries_kind_check,
  ADD CONSTRAINT notification_entries_kind_check CHECK(kind IN (
    'project.reply','project.mention','creator.followed','note.liked',
    'note.rated','note.commented','comment.replied',
    'dm.message','message.mention','message.reply','friend.requested',
    'server.join_requested','server.join_approved','server.join_rejected',
    'channel.join_requested','channel.join_approved','channel.join_rejected',
    'order.paid','order.shipped'
  ));
--> statement-breakpoint
CREATE INDEX notification_resource ON notification_entries(resource_id,kind);
--> statement-breakpoint
CREATE UNIQUE INDEX notification_single_account_message ON notification_entries(recipient_id,resource_id)
  WHERE kind IN ('dm.message','message.mention','message.reply');
--> statement-breakpoint
CREATE FUNCTION account_notification_family_v1(event_kind text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN event_kind IN ('dm.message','message.mention','message.reply') THEN 'messages'
    WHEN event_kind='friend.requested' THEN 'friendships'
    WHEN event_kind IN ('server.join_requested','server.join_approved','server.join_rejected') THEN 'server_join_requests'
    WHEN event_kind IN ('channel.join_requested','channel.join_approved','channel.join_rejected') THEN 'channel_join_requests'
    WHEN event_kind IN ('order.paid','order.shipped') THEN 'orders'
  END
$$;
--> statement-breakpoint
-- Both publication and reads resolve the same real, current resource. The
-- writer supplies only a table name from TG_TABLE_NAME and the row's UUID.
-- A non-null viewer bounds the lookup to a single recipient on every read.
CREATE FUNCTION account_notification_targets_v1(family text, item uuid, viewer uuid)
RETURNS TABLE(actor uuid,recipient uuid,event_kind text,title text,preview text,target jsonb)
LANGUAGE plpgsql STABLE ROWS 4 SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF family IS NULL OR item IS NULL THEN RETURN; END IF;
  IF family='messages' THEN
    RETURN QUERY
    SELECT m.author_id,d.user_id,
      CASE WHEN c.kind::text='dm' THEN 'dm.message'
           WHEN parent.author_id=d.user_id THEN 'message.reply' ELSE 'message.mention' END,
      CASE WHEN c.kind::text='server' THEN c.name::text END,left(m.content,140),
      jsonb_build_object('type','message','channelId',c.id,'serverId',c.server_id,
                         'messageId',m.id,'threadId',m.thread_id)
    FROM messages m JOIN channels c ON c.id=m.channel_id AND NOT c.is_archived
      AND (c.topic IS NULL OR c.topic NOT LIKE 'shadow:buddy-inbox:%')
    LEFT JOIN threads t ON t.id=m.thread_id AND t.channel_id=c.id AND NOT t.is_archived
    LEFT JOIN messages parent ON parent.id=coalesce(m.reply_to_id,t.parent_message_id)
      AND parent.channel_id=c.id AND parent.id<>m.id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN c.dm_user_a_id=m.author_id THEN c.dm_user_b_id
                  WHEN c.dm_user_b_id=m.author_id THEN c.dm_user_a_id END AS user_id
        WHERE c.kind::text='dm'
      UNION
      SELECT parent.author_id WHERE c.kind::text='server'
      UNION
      SELECT CASE WHEN x.entry->>'userId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                  THEN (x.entry->>'userId')::uuid END
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.metadata->'mentions')='array'
             THEN m.metadata->'mentions' ELSE '[]'::jsonb END) WITH ORDINALITY x(entry,n)
      WHERE c.kind::text='server' AND x.n<=20 AND x.entry->>'kind'='user'
        AND x.entry->>'targetId'=x.entry->>'userId'
        AND x.entry->>'token'='<@'||(x.entry->>'userId')||'>'
        AND strpos(m.content,x.entry->>'token')>0
    ) d
    WHERE m.id=item AND m.project_request_id IS NULL AND m.project_deleted_at IS NULL
      AND (m.thread_id IS NULL OR t.id IS NOT NULL)
      AND d.user_id<>m.author_id AND (viewer IS NULL OR viewer=d.user_id)
      AND (
        (c.kind::text='dm' AND EXISTS(SELECT 1 FROM channel_members cm
          WHERE cm.channel_id=c.id AND cm.user_id=d.user_id)
          AND EXISTS(SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.user_id=m.author_id)
          AND NOT EXISTS(SELECT 1 FROM friendships f WHERE f.status='blocked' AND (
            (f.requester_id=d.user_id AND f.addressee_id=m.author_id) OR
            (f.requester_id=m.author_id AND f.addressee_id=d.user_id))))
        OR (c.kind::text='server' AND EXISTS(
          SELECT 1 FROM members r WHERE r.server_id=c.server_id AND r.user_id=d.user_id
            AND (NOT c.is_private OR r.role IN ('owner','admin') OR EXISTS(
              SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.user_id=d.user_id)))
          AND EXISTS(SELECT 1 FROM members a WHERE a.server_id=c.server_id AND a.user_id=m.author_id
            AND (NOT c.is_private OR a.role IN ('owner','admin') OR EXISTS(
              SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.user_id=m.author_id))))
      );
  ELSIF family='friendships' THEN
    RETURN QUERY SELECT f.requester_id,f.addressee_id,'friend.requested'::text,NULL::text,NULL::text,
      jsonb_build_object('type','friendRequest','requestId',f.id)
    FROM friendships f WHERE f.id=item AND f.status='pending' AND (viewer IS NULL OR f.addressee_id=viewer)
      AND NOT EXISTS(SELECT 1 FROM friendships b WHERE b.requester_id=f.addressee_id
        AND b.addressee_id=f.requester_id AND b.status='blocked');
  ELSIF family='server_join_requests' THEN
    RETURN QUERY
    SELECT DISTINCT r.user_id,m.user_id,'server.join_requested'::text,s.name::text,NULL::text,
      jsonb_build_object('type','serverRequest','serverId',s.id,'requestId',r.id,'status',r.status)
    FROM server_join_requests r JOIN servers s ON s.id=r.server_id
    JOIN members m ON m.server_id=s.id AND m.role IN ('owner','admin')
    WHERE r.id=item AND r.status='pending' AND NOT s.is_public AND (viewer IS NULL OR viewer=m.user_id)
      AND NOT EXISTS(SELECT 1 FROM members a WHERE a.server_id=s.id AND a.user_id=r.user_id)
    UNION ALL
    SELECT r.reviewed_by,r.user_id,'server.join_'||r.status,s.name::text,NULL::text,
      jsonb_build_object('type','serverRequest','serverId',s.id,'requestId',r.id,'status',r.status)
    FROM server_join_requests r JOIN servers s ON s.id=r.server_id
    WHERE r.id=item AND r.status IN ('approved','rejected') AND r.reviewed_by IS NOT NULL
      AND r.reviewed_at IS NOT NULL AND (viewer IS NULL OR
        (viewer=r.user_id AND (r.status='rejected' OR EXISTS(
          SELECT 1 FROM members m WHERE m.server_id=s.id AND m.user_id=r.user_id))));
  ELSIF family='channel_join_requests' THEN
    RETURN QUERY
    SELECT DISTINCT r.user_id,m.user_id,'channel.join_requested'::text,c.name::text,NULL::text,
      jsonb_build_object('type','channelRequest','serverId',c.server_id,
                         'channelId',c.id,'requestId',r.id,'status',r.status)
    FROM channel_join_requests r JOIN channels c ON c.id=r.channel_id
    JOIN members m ON m.server_id=c.server_id
    WHERE r.id=item AND r.status='pending' AND c.kind::text='server' AND c.is_private
      AND NOT c.is_archived AND (viewer IS NULL OR m.user_id=viewer)
      AND (c.topic IS NULL OR c.topic NOT LIKE 'shadow:buddy-inbox:%')
      AND EXISTS(SELECT 1 FROM members a WHERE a.server_id=c.server_id AND a.user_id=r.user_id)
      AND NOT EXISTS(SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.user_id=r.user_id)
      AND (m.role IN ('owner','admin') OR EXISTS(
        SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.user_id=m.user_id))
    UNION ALL
    SELECT r.reviewed_by,r.user_id,'channel.join_'||r.status,c.name::text,NULL::text,
      jsonb_build_object('type','channelRequest','serverId',c.server_id,
                         'channelId',c.id,'requestId',r.id,'status',r.status)
    FROM channel_join_requests r JOIN channels c ON c.id=r.channel_id
    WHERE r.id=item AND r.status IN ('approved','rejected') AND r.reviewed_by IS NOT NULL
      AND r.reviewed_at IS NOT NULL AND c.kind::text='server' AND NOT c.is_archived
      AND (c.topic IS NULL OR c.topic NOT LIKE 'shadow:buddy-inbox:%')
      AND EXISTS(SELECT 1 FROM members a WHERE a.server_id=c.server_id AND a.user_id=r.user_id)
      AND (viewer IS NULL OR (viewer=r.user_id AND (r.status='rejected' OR EXISTS(
        SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.user_id=r.user_id))));
  ELSIF family='orders' THEN
    -- Only the buyer sees their order. Do not copy addresses, prices,
    -- tracking numbers, notes, tokens or product data into the inbox.
    RETURN QUERY
    SELECT coalesce(s.owner_user_id,v.owner_id),o.buyer_id,m.kind,s.name::text,NULL::text,
      jsonb_build_object('type','order','orderId',o.id)
    FROM orders o JOIN shops s ON s.id=o.shop_id LEFT JOIN servers v ON v.id=s.server_id
    CROSS JOIN LATERAL (VALUES ('order.paid',o.paid_at),('order.shipped',o.shipped_at)) AS m(kind,occurred)
    WHERE o.id=item AND m.occurred IS NOT NULL AND (viewer IS NULL OR viewer=o.buyer_id)
      AND o.status IN ('paid','processing','shipped','delivered','completed')
      AND (m.kind='order.paid' OR o.status IN ('shipped','delivered','completed'));
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION account_notification_targets_v1(text,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE VIEW notification_account_visible_v1 AS
SELECT e.id,e.recipient_id,a.title,a.preview,a.target
FROM notification_entries e
CROSS JOIN LATERAL account_notification_targets_v1(account_notification_family_v1(e.kind),
  CASE WHEN e.resource_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN e.resource_id::uuid END,
  e.recipient_id) a
WHERE account_notification_family_v1(e.kind) IS NOT NULL
  AND a.actor=e.actor_id AND a.recipient=e.recipient_id AND a.event_kind=e.kind;
--> statement-breakpoint
CREATE FUNCTION publish_account_notification_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE
  candidate record;
  row_id uuid;
BEGIN
  IF TG_OP='DELETE' THEN row_id:=OLD.id; ELSE row_id:=NEW.id; END IF;
  IF TG_OP='INSERT' AND TG_TABLE_NAME='messages' THEN
    IF NEW.project_request_id IS NOT NULL THEN RETURN NEW; END IF;
    -- The normal channel write path has no recipients. Avoid building the
    -- mention graph or looking up memberships for plain messages.
    IF NEW.thread_id IS NULL AND NEW.reply_to_id IS NULL
       AND (NEW.metadata->'mentions' IS NULL OR NEW.metadata->'mentions'='[]'::jsonb)
       AND NOT EXISTS(SELECT 1 FROM channels c WHERE c.id=NEW.channel_id AND c.kind='dm')
    THEN RETURN NEW; END IF;
  END IF;
  IF TG_OP='UPDATE' AND TG_TABLE_NAME IN ('friendships','server_join_requests','channel_join_requests') THEN
    IF OLD.status=NEW.status THEN RETURN NEW; END IF;
  END IF;
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='orders' THEN
    IF NEW.status IN ('refunded','cancelled') THEN
      DELETE FROM notification_entries WHERE resource_id=row_id::text AND kind IN ('order.paid','order.shipped');
      RETURN NEW;
    END IF;
  END IF;
  -- Re-requests can reuse the same domain UUID. Clear completed work for
  -- all reviewers before publishing the decision or a fresh pending action.
  IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND TG_TABLE_NAME<>'orders') THEN
    DELETE FROM notification_entries
      WHERE resource_id=OLD.id::text AND account_notification_family_v1(kind)=TG_TABLE_NAME::text;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  -- Stable ordering avoids deadlocks for overlapping recipient sets.
  FOR candidate IN
    SELECT DISTINCT x.actor,x.recipient,x.event_kind
    FROM account_notification_targets_v1(TG_TABLE_NAME::text,row_id,NULL) x
    WHERE x.recipient<>x.actor
    ORDER BY x.recipient,x.event_kind
  LOOP
    IF TG_OP='UPDATE' AND TG_TABLE_NAME='orders' THEN
      -- Historical payments are not imported on a later shipping update.
      IF (candidate.event_kind='order.paid' AND OLD.paid_at IS NOT NULL)
        OR (candidate.event_kind='order.shipped' AND OLD.shipped_at IS NOT NULL) THEN CONTINUE; END IF;
    END IF;
    PERFORM enqueue_notification_v1(candidate.recipient::text,candidate.actor::text,candidate.event_kind,row_id::text);
  END LOOP;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION publish_account_notification_v1() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER account_message_notification AFTER INSERT OR DELETE ON messages
  FOR EACH ROW EXECUTE FUNCTION publish_account_notification_v1();
--> statement-breakpoint
CREATE TRIGGER account_friend_notification AFTER INSERT OR UPDATE OF status OR DELETE ON friendships
  FOR EACH ROW EXECUTE FUNCTION publish_account_notification_v1();
--> statement-breakpoint
CREATE TRIGGER account_server_notification AFTER INSERT OR UPDATE OF status OR DELETE ON server_join_requests
  FOR EACH ROW EXECUTE FUNCTION publish_account_notification_v1();
--> statement-breakpoint
CREATE TRIGGER account_channel_notification AFTER INSERT OR UPDATE OF status OR DELETE ON channel_join_requests
  FOR EACH ROW EXECUTE FUNCTION publish_account_notification_v1();
--> statement-breakpoint
CREATE TRIGGER account_order_notification AFTER INSERT OR UPDATE OF status,paid_at,shipped_at OR DELETE ON orders
  FOR EACH ROW EXECUTE FUNCTION publish_account_notification_v1();
--> statement-breakpoint
-- Hints only. Never promote an old message to a new delivery when it is
-- edited, or treat an invalidation as a read receipt. Deferred access is
-- always checked by notification_account_visible_v1 on the next request.
CREATE FUNCTION invalidate_account_notification_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_TABLE_NAME IN ('members','channel_members') THEN
    PERFORM signal_notification_recipient_v1(OLD.user_id::text)
      WHERE EXISTS(SELECT 1 FROM notification_entries WHERE recipient_id=OLD.user_id);
  ELSIF TG_TABLE_NAME='messages' THEN
    IF NEW.project_request_id IS NULL THEN
      PERFORM signal_notification_recipient_v1(e.recipient_id::text) FROM notification_entries e
        WHERE e.resource_id=NEW.id::text AND e.kind IN ('dm.message','message.reply','message.mention');
    END IF;
  ELSIF TG_TABLE_NAME='channels' THEN
    IF NEW.kind::text='project' OR
       (NEW.is_archived=OLD.is_archived AND NEW.is_private=OLD.is_private) THEN RETURN NULL; END IF;
    PERFORM signal_notification_recipient_v1(affected.recipient_id::text) FROM (
      SELECT e.recipient_id FROM messages m JOIN notification_entries e ON e.resource_id=m.id::text
        WHERE m.channel_id=NEW.id AND e.kind IN ('dm.message','message.reply','message.mention')
      UNION
      SELECT e.recipient_id FROM channel_join_requests r JOIN notification_entries e ON e.resource_id=r.id::text
        WHERE r.channel_id=NEW.id AND account_notification_family_v1(e.kind)='channel_join_requests'
    ) affected;
  ELSIF TG_TABLE_NAME='friendships' THEN
    IF TG_OP<>'DELETE' THEN
      IF NEW.status='blocked' THEN
        PERFORM signal_notification_recipient_v1(NEW.requester_id::text);
        PERFORM signal_notification_recipient_v1(NEW.addressee_id::text);
      END IF;
    END IF;
    IF TG_OP<>'INSERT' THEN
      IF OLD.status='blocked' THEN
        PERFORM signal_notification_recipient_v1(OLD.requester_id::text);
        PERFORM signal_notification_recipient_v1(OLD.addressee_id::text);
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION invalidate_account_notification_v1() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER account_review_access AFTER DELETE OR UPDATE OF role ON members
  FOR EACH ROW EXECUTE FUNCTION invalidate_account_notification_v1();
--> statement-breakpoint
CREATE TRIGGER account_channel_access AFTER DELETE ON channel_members
  FOR EACH ROW EXECUTE FUNCTION invalidate_account_notification_v1();
--> statement-breakpoint
CREATE TRIGGER account_message_edited AFTER UPDATE OF content,metadata ON messages
  FOR EACH ROW EXECUTE FUNCTION invalidate_account_notification_v1();
--> statement-breakpoint
CREATE TRIGGER account_channel_archived AFTER UPDATE OF is_archived,is_private ON channels
  FOR EACH ROW EXECUTE FUNCTION invalidate_account_notification_v1();
--> statement-breakpoint
CREATE TRIGGER account_direct_access AFTER INSERT OR DELETE OR UPDATE OF status ON friendships
  FOR EACH ROW EXECUTE FUNCTION invalidate_account_notification_v1();
--> statement-breakpoint
-- Narrow, dependency-checked removal. A remaining consumer must fail the
-- migration rather than cause unrelated tables or views to be dropped.
DROP TABLE IF EXISTS notification_deliveries,notification_events,
  notification_preferences,notification_channel_preferences,
  space_app_notification_preferences,space_app_notification_topics,
  user_push_tokens,user_web_push_subscriptions,notifications;
--> statement-breakpoint
DROP TYPE IF EXISTS notification_type,notification_strategy,notification_channel,notification_delivery_status;
