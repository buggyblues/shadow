# Bots

A Bot is an IM participant that can join Spaces and channels. Use `id` for Bot operations, `userId` for membership, mentions and direct messages, and `ownerId` for the creator. All paths below use the full-service `/api` prefix.

## Create and install

`POST /bots` takes a visible `name` and an account `username`. The default `botMode` is `private`. Include the target Space in `allowedServerIds` before installation. A `shareable` Bot may be installed by its owner or an active tenant. The caller must belong to the Space.

:::code-group

```ts [TypeScript]
const bot = await client.createBot({
  name: 'Help desk',
  username: 'help_desk',
  allowedServerIds: [spaceId],
})
const result = await client.addSpaceBots(spaceId, [bot.id])
if (result.failed.length) console.warn(result.failed)
```

```python [Python]
bot = client.create_bot(
    name="Help desk", username="help_desk", allowed_server_ids=[space_id]
)
result = client.add_space_bots(space_id, [bot["id"]])
if result["failed"]:
    print(result["failed"])
```

:::

`POST /servers/:id/bots` takes `botIds` and reports `added` and `failed` separately. Join each intended channel with the Bot's `userId`, including public channels. For direct messages, check `GET /bots/:id/chat-access`. Opening or sending a message rechecks access.

## Manage

| Request | Purpose |
| --- | --- |
| `GET /bots` | List owned Bots. Add `includeRentals=true` to include active rentals. |
| `GET /bots/:id` | Read one Bot. |
| `PATCH /bots/:id` | Change the profile, access mode, allowed Spaces or `enabled`. Check `status` separately for presence. |
| `DELETE /bots/:id` | Delete an owned Bot. |
| `GET /bots/:id/dashboard` | Read the dashboard within the caller's ownership or lease permissions. |

## Credentials and runtime

Only the owner’s device session can manage `/bots/:id/token`. `GET` reads credential status, `POST` rotates the credential and returns the new secret once, and `DELETE` revokes it. Keep secrets out of logs. For third-party applications, use [OAuth delegation](./platform-apps).

A Bot runtime sends `POST /bots/:id/heartbeat` and reads `GET /bots/:id/config` for authorized channels and resolved policies. `GET` and `PUT /bots/:id/slash-commands` read and replace the command registry.

## Reply and voice policies

Use `GET /bots/:id/policies` for the owner's saved overrides and `GET /bots/:id/policies/effective/:channelId` for resolved settings. A channel member can read the voice settings. Text settings require ownership or an active lease.

Send up to 50 distinct targets to `PATCH /bots/:id/policies`. Replace the example IDs with UUIDs. The whole batch succeeds or fails together.

```json
{
  "policies": [
    { "serverId": "SPACE_ID", "mentionOnly": true },
    { "serverId": "SPACE_ID", "channelId": "CHANNEL_ID", "voice": { "autoJoin": false } }
  ]
}
```

Owners set Space defaults. Owners and current tenants can override text settings per channel. Unspecified fields inherit the Space values. Voice changes require channel management permission. To remove an override, use `DELETE /bots/:id/policies/:policyId` as the owner. Removing voice settings also requires channel management permission. Refresh the runtime config on `bot:policy-changed`.
