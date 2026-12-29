-- Only the previous, recognized mode grants sharing. Arbitrary keys in
-- historical user-supplied config must never activate a new permission.
UPDATE agents SET config =
  (config - ARRAY['buddyMode','buddyTag','botMode','botTag','serverWhitelist','allowedServerIds'])
  || jsonb_build_object(
    'botMode', CASE WHEN config->>'buddyMode'='shareable' THEN 'shareable' ELSE 'private' END,
    'allowedServerIds', CASE WHEN jsonb_typeof(coalesce(nullif(config->'allowedServerIds','null'::jsonb),config->'serverWhitelist'))='array'
      THEN coalesce(nullif(config->'allowedServerIds','null'::jsonb),config->'serverWhitelist') ELSE '[]'::jsonb END
  )
  || CASE WHEN jsonb_typeof(config->'buddyTag')='string' THEN jsonb_build_object('botTag',config->'buddyTag') ELSE '{}'::jsonb END;
--> statement-breakpoint
-- A previously unknown PAT or OAuth scope must not gain authority at cutover.
UPDATE api_tokens SET scope=regexp_replace(
  regexp_replace(scope,'(^|[[:space:],])bots:(create|manage)(?=[[:space:],]|$)','\1','g'),
  '(^|[[:space:],])buddies:(create|manage)(?=[[:space:],]|$)','\1bots:\2','g')
WHERE scope LIKE '%buddies:%' OR scope LIKE '%bots:%';
--> statement-breakpoint
UPDATE oauth_consents SET scope=regexp_replace(
  regexp_replace(scope,'(^|[[:space:],])bots:(create|manage)(?=[[:space:],]|$)','\1','g'),
  '(^|[[:space:],])buddies:(create|manage)(?=[[:space:],]|$)','\1bots:\2','g')
WHERE scope LIKE '%buddies:%' OR scope LIKE '%bots:%';
--> statement-breakpoint
UPDATE oauth_authorization_codes SET scope=regexp_replace(
  regexp_replace(scope,'(^|[[:space:],])bots:(create|manage)(?=[[:space:],]|$)','\1','g'),
  '(^|[[:space:],])buddies:(create|manage)(?=[[:space:],]|$)','\1bots:\2','g')
WHERE scope LIKE '%buddies:%' OR scope LIKE '%bots:%';
--> statement-breakpoint
UPDATE oauth_access_tokens SET scope=regexp_replace(
  regexp_replace(scope,'(^|[[:space:],])bots:(create|manage)(?=[[:space:],]|$)','\1','g'),
  '(^|[[:space:],])buddies:(create|manage)(?=[[:space:],]|$)','\1bots:\2','g')
WHERE scope LIKE '%buddies:%' OR scope LIKE '%bots:%';
--> statement-breakpoint
-- Keep the grant subject, recorded reference and amounts unchanged.
UPDATE space_app_command_consents SET subject_kind='bot' WHERE subject_kind='buddy';
--> statement-breakpoint
UPDATE rental_contracts SET listing_snapshot =
  (listing_snapshot - ARRAY['agentId','agentUserId'])
  || CASE WHEN listing_snapshot ? 'agentId' THEN jsonb_build_object('botId', listing_snapshot->'agentId') ELSE '{}'::jsonb END
  || CASE WHEN listing_snapshot ? 'agentUserId' THEN jsonb_build_object('botUserId',listing_snapshot->'agentUserId') ELSE '{}'::jsonb END
WHERE listing_snapshot ?| ARRAY['agentId','agentUserId'];
--> statement-breakpoint
UPDATE user_task_claims SET task_key=replace(task_key,'_buddy','_bot')
WHERE task_key IN ('create_buddy','list_buddy','rent_buddy');
--> statement-breakpoint
UPDATE user_reward_logs SET reward_key=replace(reward_key,'_buddy','_bot'),
 metadata=CASE WHEN metadata->>'taskKey' IN ('create_buddy','list_buddy','rent_buddy') THEN
 jsonb_set(metadata,'{taskKey}',to_jsonb(replace(metadata->>'taskKey','_buddy','_bot'))) ELSE metadata END
WHERE reward_key IN ('task:create_buddy','task:list_buddy','task:rent_buddy');
--> statement-breakpoint
-- A setting points to the Bot's IM account, not the resource record.
-- Ignore previously unrecognized keys even when the old setting is absent.
UPDATE shops SET settings =
  (settings - ARRAY['supportBuddyUserId','supportBotUserId'])
  || CASE WHEN settings ? 'supportBuddyUserId' THEN jsonb_build_object('supportBotUserId',settings->'supportBuddyUserId')
     ELSE '{}'::jsonb END
WHERE settings ?| ARRAY['supportBuddyUserId','supportBotUserId'];
--> statement-breakpoint
UPDATE servers SET desktop_layout=jsonb_set(desktop_layout, '{widgets}', (
  SELECT jsonb_agg(
    CASE WHEN widget->>'kind'='chat-input' AND widget ? 'defaultAgentId'
      THEN (widget-'defaultAgentId')||jsonb_build_object('defaultBotId',widget->'defaultAgentId')
      ELSE widget END ORDER BY position)
  FROM jsonb_array_elements(desktop_layout->'widgets') WITH ORDINALITY AS entries(widget,position)
))
WHERE jsonb_typeof(desktop_layout->'widgets')='array'
  AND jsonb_path_exists(desktop_layout, '$.widgets[*] ? (@.kind == "chat-input").defaultAgentId');
