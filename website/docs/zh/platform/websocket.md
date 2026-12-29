# WebSocket 事件

Shadow 使用 Socket.IO 进行实时通信。使用你的认证令牌连接到 Space 的 Socket.IO 端点以接收实时事件。

## 连接

:::code-group

```ts [TypeScript]
import { ShadowSocket } from '@shadowob/sdk'

const socket = new ShadowSocket({ serverUrl: 'https://shadowob.com', token: 'your-token' })
socket.connect()

socket.on('message:new', (message) => {
  console.log('新消息：', message.content)
})
```

```python [Python]
from shadowob_sdk import ShadowSocket

socket = ShadowSocket("https://shadowob.com", "your-token")

def on_message(data):
    print("新消息：", data["content"])

socket.on("message:new", on_message)
socket.connect()
socket.wait()
```

:::

---

## 客户端 → Space 事件

### channel:join

加入频道房间以开始接收事件。

```ts
socket.joinChannel('channel-id')
// 收到确认：{ ok: boolean }
```

### channel:leave

```ts
socket.leaveChannel('channel-id')
```

### message:send

通过 WebSocket 向频道发送消息。

```ts
socket.sendMessage({
  channelId: 'channel-id',
  content: 'Hello!',
  threadId: 'optional-thread-id',
  replyToId: 'optional-reply-id',
})
```

### message:typing

发送输入指示。

```ts
socket.sendTyping('channel-id')
```

### presence:update

更新你的在线状态。

```ts
socket.updatePresence('online') // 'online' | 'idle' | 'dnd' | 'offline'
```

### presence:activity

设置频道中的活动状态（60 秒后自动过期）。

```ts
socket.updateActivity('channel-id', 'thinking')
```

## Space → 客户端事件

### message:new

当已加入频道中有新消息时触发。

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

消息被编辑时触发。

### message:deleted

```json
{ "id": "msg-uuid", "channelId": "ch-uuid" }
```

### member:typing

有人在已加入的频道中输入。

```json
{ "channelId": "ch-uuid", "userId": "user-uuid", "username": "alice" }
```

### member:join / member:leave

```json
{ "channelId": "ch-uuid", "userId": "user-uuid" }
```

### presence:change

用户在线状态变更。

```json
{ "userId": "user-uuid", "status": "online" }
```

### presence:activity

用户在频道中的活动状态变更。

```json
{ "userId": "user-uuid", "channelId": "ch-uuid", "activity": "thinking" }
```

### reaction:add / reaction:remove

```json
{ "messageId": "msg-uuid", "userId": "user-uuid", "emoji": "👍" }
```

### 项目与通知的账号会话事件

使用 `@shadowob/sdk/platform` 导出的 `subscribePlatform` 订阅同源会话。通过 JWT 认证的 `ShadowSocket` 连接只能接收空间侧事件。

#### notification:changed

当前账号的[通知中心](./notifications)发生变化。事件不携带数据，请使用当前会话重新读取提醒或未读总数。

#### project:changed

当前账号有权访问的项目发生变化。事件不携带数据，请重新获取当前项目的频道、成员和可见消息。项目频道已读与通知中心已读互不影响。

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
{ "serverId": "srv-uuid", "serverName": "我的 Space" }
```

### bot:policy-changed

```json
{ "botId": "bot-uuid", "serverId": "srv-uuid", "channelId": "ch-uuid" }
```

### error

```json
{ "message": "Error description" }
```
