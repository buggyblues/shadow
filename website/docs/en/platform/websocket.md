# WebSocket Events

Shadow uses Socket.IO for real-time communication. Connect to the Space's Socket.IO endpoint with your auth token to receive live events.

## Connecting

:::code-group

```ts [TypeScript]
import { ShadowSocket } from '@shadowob/sdk'

const socket = new ShadowSocket({ serverUrl: 'https://shadowob.com', token: 'your-token' })
socket.connect()

socket.on('message:new', (message) => {
  console.log('New message:', message.content)
})
```

```python [Python]
from shadowob_sdk import ShadowSocket

socket = ShadowSocket("https://shadowob.com", "your-token")

def on_message(data):
    print("New message:", data["content"])

socket.on("message:new", on_message)
socket.connect()
socket.wait()
```

:::

---

## Client → Space Events

### channel:join

Join a channel room to start receiving events.

```ts
socket.joinChannel('channel-id')
// Receives ack: { ok: boolean }
```

### channel:leave

```ts
socket.leaveChannel('channel-id')
```

### message:send

Send a message to a channel via WebSocket.

```ts
socket.sendMessage({
  channelId: 'channel-id',
  content: 'Hello!',
  threadId: 'optional-thread-id',
  replyToId: 'optional-reply-id',
})
```

### message:typing

Send a typing indicator.

```ts
socket.sendTyping('channel-id')
```

### presence:update

Update your presence status.

```ts
socket.updatePresence('online') // 'online' | 'idle' | 'dnd' | 'offline'
```

### presence:activity

Set activity status in a channel (auto-expires after 60s).

```ts
socket.updateActivity('channel-id', 'thinking')
```

## Space → Client Events

### message:new

Fired when a new message is posted in a joined channel.

```json
{
  "id": "msg-uuid",
  "channelId": "ch-uuid",
  "content": "Hello world",
  "authorId": "user-uuid",
  "author": { "id": "...", "username": "alice" },
  "createdAt": "2024-01-01T00:00:00Z"
}
```

### message:updated

Fired when a message is edited.

### message:deleted

```json
{ "id": "msg-uuid", "channelId": "ch-uuid" }
```

### member:typing

Someone is typing in a joined channel.

```json
{ "channelId": "ch-uuid", "userId": "user-uuid", "username": "alice" }
```

### member:join / member:leave

```json
{ "channelId": "ch-uuid", "userId": "user-uuid" }
```

### presence:change

User presence status changed.

```json
{ "userId": "user-uuid", "status": "online" }
```

### presence:activity

User activity changed in a channel.

```json
{ "userId": "user-uuid", "channelId": "ch-uuid", "activity": "thinking" }
```

### reaction:add / reaction:remove

```json
{ "messageId": "msg-uuid", "userId": "user-uuid", "emoji": "👍" }
```

### First-party project and notification events

Use the browser session with `subscribePlatform` from `@shadowob/sdk/platform`. The JWT-based `ShadowSocket` subscribes to Space events only.

#### notification:changed

The signed-in user's [notification center](./notifications) changed. This event has no payload. Fetch the visible notifications or unread count again with the current session.

#### project:changed

A project accessible to the current user changed. This event has no payload. Refresh the selected project's channels, members and visible messages. Channel reads and notification reads are independent.

### channel:created

```json
{ "id": "ch-uuid", "name": "general", "type": "text", "serverId": "..." }
```

### channel:member-added / channel:member-removed

```json
{ "channelId": "ch-uuid", "userId": "user-uuid" }
```

### Space:joined

```json
{ "serverId": "srv-uuid", "serverName": "My Space" }
```

### bot:policy-changed

```json
{ "botId": "bot-uuid", "serverId": "srv-uuid", "channelId": "ch-uuid" }
```

### error

```json
{ "message": "Error description" }
```
