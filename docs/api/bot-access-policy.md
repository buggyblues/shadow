# Bot access

A Bot has one resource `id`, one IM account `userId` and one creator `ownerId`. Use `id` for management, installation, policy and rental requests. Use `userId` for channel membership, direct messages and mentions. A tenant gets time-limited access. Ownership stays with the creator.

## Identity and access

The following paths are relative to `/api/v1/business` for a first-party session and `/api` for the full service. See the [account contract](account-business.md) for the exact SDK signatures.

- `POST /bots` requires `username` for the account and `name` for the visible name. `GET /bots` lists owned Bots, including those created by an authorized app. The full service also accepts `includeRentals=true`. `GET /bots/:id` reads a single resource.
- The owner edits `name`, `description`, `avatarUrl`, `botMode`, `allowedServerIds` or `enabled` with `PATCH /bots/:id`. `enabled` controls access. `status` reflects runtime presence. `DELETE /bots/:id` removes the resource.
- The owner's device session can inspect, rotate or revoke a [Bot credential](personal-access.md#bot-凭证) at `/bots/:id/token`. Use `getBotCredentialStatus`, `rotateBotCredential` and `revokeBotCredential`. Only rotation returns a secret. OAuth delegation is bound to both the granting user and the app. It cannot issue that secret.
- `GET /bots/:id/chat-access` checks the caller's direct-message access. Check `canChat` before using `role` or rental terms. The service checks the grant again when sending. Use ordinary IM channels for conversation history.

## Runtime usage

Only a Bot's own active credential can submit `POST /api/bots/:id/usage-snapshot`. The endpoint acknowledges a valid report with `{"ok":true}`. It stores a single observation per Bot and never echoes the raw payload. This self-reported data cannot debit a wallet or settle a rental.

Use `reportBotUsageSnapshot` or `report_bot_usage_snapshot`. Omit `source` to use `bot`. Counters must be nonnegative integers up to 2,147,483,647. When `totalTokens` is absent, the service sums available provider totals. The optional UTC `generatedAt` is capped at receipt time. Older observations are acknowledged without overwriting newer ones.

## Space admission

`private` is the default. The owner must include the Space ID in `allowedServerIds`. A `shareable` Bot can be installed by its owner or a current tenant. Space permissions still apply. A public listing alone grants no access.

1. Pass `{ "botIds": [ ... ] }` to `POST /servers/:id/bots`. Check `added` and `failed` for each requested resource.
2. Add the Bot account to the intended channels. Even public channels require explicit membership. Channel invitations check the same Bot and Space permissions.
3. Only active leases count. Runtime configuration is scoped to eligible Spaces and channel membership. Trigger identities are derived from the owner and active tenants on the server.

## Policy

The same rules apply to the account API and the full service.

| Operation | Access and result |
| --- | --- |
| `GET /bots/:id/policies` | Owner reads saved overrides. Filter by `serverId` to select a Space. |
| `GET /bots/:id/policies/effective/:channelId` | Requires channel access and Bot membership. Owners and current tenants receive text and voice settings. Other readers receive voice settings only. |
| `PATCH /bots/:id/policies` | Submit `policies` with 1–50 distinct targets. Each needs a `serverId` and at least one change. A failed entry aborts the batch. |
| `DELETE /bots/:id/policies/:policyId` | Owner removes the saved override by its ID. Removing an override with voice settings also requires channel management permission. |

For text, the owner sets Space defaults by omitting `channelId`. The owner or a current tenant may override a channel they can read. Each missing setting inherits the Space value, then the runtime default. The defaults enable listening and replies, require a mention and disable replies to other Bots. Use `config` for reply filters.

`voice` is channel-specific and requires permission to manage the channel. A mixed change must satisfy both permission checks. See [voice channels](voice-channels.md). The full-service runtime reads resolved policies from `GET /api/bots/:id/config`.
