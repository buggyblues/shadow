# Project IM

These operations extend [project channels](project-channels.md). [Community messaging](messages.md) and direct messages keep their own access checks. A friendship or a membership tier grants no project access.

The first-party session and live project membership authorize each request. All paths below are relative to /api/v1/project-services/{projectId}. Voice sessions use a project's existing channel as their room. Renew credentials before expiry with the same call. Polls accept 2–10 answers, use 1-based choices, and close after seven days. An empty choice list clears a vote. Muting suppresses new mention/reply deliveries, without advancing read cursors. Bookmarks return the latest 200 live messages.

- GET /capabilities `projectCapabilities`
- GET /preferences `projectPreferences`
- PUT /channels/read-all `readAllProjectChannels`
- PUT /channels/{channelId}/mute `muteProjectChannel`
- PUT /channels/{channelId}/messages/{messageId}/bookmark `bookmarkProjectMessage`
- GET /channels/{channelId}/messages/{messageId}/reactions/{emoji} `projectReactors`
- POST /channels/{channelId}/polls `createProjectPoll`
- GET /channels/{channelId}/messages/{messageId}/poll `projectPoll`
- PUT /channels/{channelId}/messages/{messageId}/poll `updateProjectPoll`
- POST /channels/{channelId}/voice `projectVoice`

Within /channels/{channelId}/messages/{messageId}, POST /attachments/{attachmentId}/transcript requests an audio transcription. GET or POST /interactive-state reads or submits one action per viewer and message revision. POST /agent explicitly delegates the author's own text to their linked computer. GET /agent reads the author's private running output. Both use the same project and account checks. Socket.IO project:watch selects the visible channel and project:typing signals input without draft content.

## Browser verification

Bundle Ninoid's plugins/messages/cloud/fixtures/project-im-entry.jsx from its workspace with esbuild, --bundle --jsx=automatic --minify --loader:.css=empty and a temporary --outfile. Pass that absolute file as SHADOW_TEST_IM_BROWSER when running project-channel-sdk.integration.test.ts with a migrated disposable database, JWT_SECRET, and Chromium installed for apps/web. Use SHADOW_TEST_IM_RTC=1 and a test Agora application to additionally require inbound audio bytes and decoded camera and screen frames. Chromium uses synthetic capture devices. The test opens a loopback server and two separate cookie jars.

Agent updates are committed by the existing worker. The turn:changed event carries no content. The requesting client re-reads active turns through the project API and uses the latest reply snapshot. Only an explicit user action can post a reply back to the channel.
