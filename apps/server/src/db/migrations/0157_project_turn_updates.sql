-- Wake only the requesting account. The browser must reauthorize the message
-- and linked computer to obtain any content, including intermediate replies.
CREATE FUNCTION signal_project_turn_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM pg_notify(
   'notification_'||left(encode(sha256(convert_to(current_schema(),'UTF8')),'hex'),40),
   'turn:'||encode(sha256(convert_to(NEW.user_id::text,'UTF8')),'hex'));
 RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER project_turn_updated AFTER INSERT OR UPDATE OF status,reply,activity
 ON cloud_agent_turns FOR EACH ROW
 WHEN (NEW.origin='im' AND NEW.message_id IS NOT NULL AND NEW.client_id=NEW.message_id)
 EXECUTE FUNCTION signal_project_turn_v1();
