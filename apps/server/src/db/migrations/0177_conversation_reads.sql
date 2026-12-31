-- Personal read-through positions share the order used for history pagination.
-- Keep the boundary after message deletion. A deleted message must not reopen
-- already read history. Room and thread removal still remove their positions.
CREATE TABLE conversation_reads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  thread_id uuid REFERENCES threads(id) ON DELETE CASCADE,
  through_message_id uuid NOT NULL,
  through_created_at timestamptz NOT NULL,
  read_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE UNIQUE INDEX conversation_reads_root ON conversation_reads(channel_id,user_id)
  WHERE thread_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX conversation_reads_thread ON conversation_reads(thread_id,channel_id,user_id)
  WHERE thread_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX conversation_reads_user ON conversation_reads(user_id);
--> statement-breakpoint
-- Signals about a private read position are delivered only to this account.
CREATE FUNCTION signal_personal_read_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify(
    'conversation_'||left(encode(sha256(convert_to(TG_TABLE_SCHEMA,'UTF8')),'hex'),40),
    encode(sha256(convert_to(NEW.channel_id::text,'UTF8')),'hex')||':'||
    encode(sha256(convert_to(NEW.user_id::text,'UTF8')),'hex'));
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER conversation_read_changed AFTER INSERT OR UPDATE ON conversation_reads
  FOR EACH ROW EXECUTE FUNCTION signal_personal_read_v1();
