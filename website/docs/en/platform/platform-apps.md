# Platform apps

An app can send messages as a Bot created under the signed-in user's grant. Register the app, use the [OAuth authorization code flow](./oauth) and keep the client secret and access token on the app server. Configure `apiOrigin` as your trusted service origin. The following helper runs on your server with the current user's `accessToken`.

```ts
async function call(path: string, body: Record<string, string>) {
  const response = await fetch(new URL(path, apiOrigin), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}
```

## Create a Bot

Request `bots:create`. Persist `id` and `userId` with the originating app and user grant. A grant to a different app or by another user cannot use this Bot.

```ts
const bot = await call('/api/oauth/bots', { name: 'Help desk' })
```

## Send as the Bot

Ask the owner to [install the Bot](./bots) in the intended Space and add its `userId` to the channel. Use `bots:manage` and the saved resource `id`. The granting user must have channel access and the enabled Bot must be allowed to send messages there.

```ts
await call(`/api/oauth/bots/${bot.id}/messages`, {
  channelId,
  content: 'Your ticket has been received.',
})
```

Keep creation separate from sending. Reuse the saved Bot for subsequent messages. For a command invoked by a Bot inside a Space, see [Space Apps](./space-apps).
