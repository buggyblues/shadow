-- Transactional invalidation for the active community and DM readers.
-- PostgreSQL coalesces equal signals in one transaction and drops rolled-back
-- writes. Keep private IDs, content and account data out of NOTIFY payloads.
CREATE FUNCTION signal_conversation_v1() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  room uuid;
  source_message uuid;
BEGIN
  IF TG_TABLE_NAME IN ('messages','threads') THEN
    room := CASE WHEN TG_OP='DELETE' THEN OLD.channel_id ELSE NEW.channel_id END;
  ELSE
    source_message := CASE WHEN TG_OP='DELETE' THEN OLD.message_id ELSE NEW.message_id END;
    SELECT channel_id INTO room FROM messages WHERE id=source_message;
  END IF;
  IF room IS NOT NULL AND EXISTS (
    SELECT 1 FROM channels WHERE id=room AND kind IN ('dm','server') AND NOT is_archived
  ) THEN
    PERFORM pg_notify(
      'conversation_'||left(encode(sha256(convert_to(TG_TABLE_SCHEMA,'UTF8')),'hex'),40),
      encode(sha256(convert_to(room::text,'UTF8')),'hex'));
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER conversation_message_changed AFTER INSERT OR UPDATE OR DELETE
  ON messages FOR EACH ROW EXECUTE FUNCTION signal_conversation_v1();
--> statement-breakpoint
CREATE TRIGGER conversation_thread_changed AFTER INSERT OR UPDATE OR DELETE
  ON threads FOR EACH ROW EXECUTE FUNCTION signal_conversation_v1();
--> statement-breakpoint
CREATE TRIGGER conversation_reaction_changed AFTER INSERT OR DELETE
  ON reactions FOR EACH ROW EXECUTE FUNCTION signal_conversation_v1();
--> statement-breakpoint
CREATE TRIGGER conversation_attachment_changed AFTER INSERT OR UPDATE OR DELETE
  ON attachments FOR EACH ROW EXECUTE FUNCTION signal_conversation_v1();
