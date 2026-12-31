-- Text and voice settings share one row. Missing fields inherit the Space defaults.
ALTER TABLE agent_policies
  ADD COLUMN voice jsonb NOT NULL DEFAULT '{}'::jsonb,
  ALTER COLUMN listen DROP NOT NULL, ALTER COLUMN listen DROP DEFAULT,
  ALTER COLUMN reply DROP NOT NULL, ALTER COLUMN reply DROP DEFAULT,
  ALTER COLUMN mention_only DROP NOT NULL, ALTER COLUMN mention_only DROP DEFAULT;
--> statement-breakpoint
-- Keep the saved text decision. Runtime identity is derived from membership and leases.
UPDATE agent_policies SET
 voice = jsonb_strip_nulls(jsonb_build_object(
   'listen', config->'voiceListen', 'autoJoin', config->'voiceAutoJoin',
   'consumeAudio', config->'voiceConsumeAudio', 'consumeScreenShare', config->'voiceConsumeScreenShare',
   'screenshotIntervalSeconds', config->'voiceScreenshotIntervalSeconds'
 )),
 config = jsonb_strip_nulls(jsonb_build_object(
   'keywords', config->'keywords', 'replyToUsers', config->'replyToUsers',
   'smartReply', config->'smartReply', 'replyToBots', config->'replyToBuddy',
   'botBlacklist', config->'buddyBlacklist', 'botWhitelist', config->'buddyWhitelist'
 ))
 WHERE config <> '{}'::jsonb;
