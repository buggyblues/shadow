-- Earlier restrictions record a pair but no explicit operator. Do not give
-- either side the ability to erase an unowned restriction.
ALTER TABLE friendships ADD COLUMN blocked_by_id uuid;
--> statement-breakpoint
ALTER TABLE friendships ADD CONSTRAINT friendships_block_owner CHECK (
  blocked_by_id IS NULL OR (status='blocked' AND blocked_by_id=requester_id AND requester_id<>addressee_id)
);
--> statement-breakpoint
CREATE INDEX friendships_user_blocks ON friendships(blocked_by_id,updated_at,id) WHERE blocked_by_id IS NOT NULL;
--> statement-breakpoint
-- Prompt active account subscriptions on all nodes to recheck DM access.
-- The listener drops unauthorized readers without sending a payload.
CREATE FUNCTION invalidate_blocked_conversation_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='blocked' THEN
    PERFORM pg_notify(
      'conversation_'||left(encode(sha256(convert_to(TG_TABLE_SCHEMA,'UTF8')),'hex'),40),
      encode(sha256(convert_to(c.id::text,'UTF8')),'hex'))
    FROM channels c WHERE c.kind='dm' AND (
      (c.dm_user_a_id=NEW.requester_id AND c.dm_user_b_id=NEW.addressee_id)
      OR (c.dm_user_a_id=NEW.addressee_id AND c.dm_user_b_id=NEW.requester_id));
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER account_dm_restricted AFTER INSERT OR UPDATE OF status ON friendships
FOR EACH ROW EXECUTE FUNCTION invalidate_blocked_conversation_v1();
