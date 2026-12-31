# 第一方会话实时订阅

使用账号服务的同源 Socket.IO 连接。握手须携带当前站点的第一方 Cookie 和匹配的 Origin，不能同时提交 Authorization 或 Socket.IO token。[事件清单](account-business.md#第一方-socketio-事件)由业务契约生成。JWT 客户端沿用完整服务的原有房间协议。

## 接入

客户端向 `conversation:watch` 发送 `{channelId, active: true}`，等待 `{ok: true}` 后通过 `client.business.messages` 等接口读取当前快照。收到 `conversation:changed` 时重新读取相关资源。事件只携带已订阅的 `channelId`，不会包含消息正文、附件、账号、计数或凭据。

退出时对同一频道发送 `{channelId, active: false}`。单个连接同时订阅上限为 16 个频道，每分钟最多提交 120 次启用请求。格式错误、频道不存在、权限不足、会话失效或超限都会被拒绝。撤权后服务端会停止对该订阅发送信号。重新获权后需要重新订阅。

TypeScript 在已有的第一方 Socket.IO 连接上使用以下接口。

```ts
import { watchConversation } from '@shadowob/sdk'

const stop = watchConversation(socket, channelId, reason => {
  if (reason === 'ready' || reason === 'changed') refreshFromServer()
})
// 退出会话时调用 stop()
```

浏览器 SDK 已通过 `subscribePlatform` 建立连接时，可以用 `subscribeConversation(channelId, refresh)` 共享连接。同一连接的同一频道只订阅一次，最后一个监听器释放时退订。断线时通知 `disconnected`，重连后重新订阅。拒绝或回执超时会通知 `unavailable`。

Python 的 `ShadowPlatformClient` 用单独的第一方回环或 HTTPS 连接监听频道，回调不接收消息内容。进入上下文后先读取快照。连接断开后重新进入上下文并读取最新状态。

```py
from threading import Event

changed = Event()
with client.watch_conversation(channel_id, changed.set):
    snapshot = client.business.messages(channel_id)
    if changed.wait(timeout=30):
        snapshot = client.business.messages(channel_id)
```

## 执行边界

- 订阅只覆盖普通社区频道与私信，不能加入频道或申请权限。[项目频道](project-channels.md)继续检查项目权限及各自的阅读位置。
- 应先应用 `0176_conversation_changes`。数据库在消息、话题、表情或附件的变更事务提交后发出频道摘要，同一事务中的相同信号会合并。回滚不发送。每个账号节点只处理本机订阅，按批次检查当前会话、成员、私密频道和拉黑状态。
- 信号用于刷新，断开期间的信号不重放。重连、恢复到前台或请求失败后，应以 HTTP 查询的当前结果为准。阅读通知中心和阅读消息是两个独立动作。
- [接口验收](business-verification.md)使用两个独立的数据库连接、真实 WebSocket 和临时账号，校验接收范围、切换账号、回滚、退订、拉黑、撤权和会话注销。

## 本人阅读进度

应用迁移 `0177_conversation_reads` 后，普通频道和私信支持以下第一方操作。

- `GET /api/v1/business/channels/:channelId/read-state` 读取本人在主会话的位置。传 `threadId` 单独读取该话题。读取不会加入频道或修改进度。
- `POST /api/v1/business/channels/:channelId/read` 传已展示的 `messageId`，话题还要传 `threadId`。先验证消息和会话范围，再按历史记录的时间及 UUID 顺序向前移动。并行设备上较早的位置和重复请求不会覆盖较新的位置。删除分界消息不重置阅读进度。
- 响应给出 `throughMessageId`、`readAt`、`latestMessageId`、`firstUnreadId` 和 `unreadCount`。未读数排除本人发言，上限为 1000，超出时 `hasMoreUnread` 为真。已有会话首次使用时从该会话历史起算。进度按消息排序计算，历史回填到分界点之前的消息视为已读。
- 本人其他订阅设备会收到 `conversation:changed`。该事件不包含阅读者或阅读时间，不发给其他成员。更改进度不会代替通知中心或项目消息的已读操作。

## 防止重复发送和管理本人消息

应用迁移 `0178_message_submissions`。第一方私信、普通频道和话题统一使用下列规则。

- 调用 `client.business.send(channelId, {clientId, content})` 或 `client.business.reply(threadId, {clientId, content})`。可以另传 `replyToId`。每次新发送生成一个 UUID，连接中断后携带相同的 UUID、正文及引用重试。省略 `clientId` 时每次调用都会创建一条消息。
- 键按作者隔离。同一作者跨设备重试返回当前消息，保留编辑后的正文。成功创建和成功重试均为 201。更换正文、频道、话题或回复对象会返回 409 和 `MESSAGE_CLIENT_ID_CONFLICT`。删除消息后重试返回 409 和 `MESSAGE_REMOVED`。回执保留请求摘要，频道或账号删除后清除。
- `PATCH /api/v1/business/messages/:id` 传 `{content}` 修改本人的消息。`DELETE /api/v1/business/messages/:id` 删除本人消息。两项操作都要求当前会话仍可访问所属频道。重试不能恢复被撤销的权限。
- 消息、收件箱记录、去重回执和[租用 Bot 的消息计量与钱包预留](rentals.md)共用一个数据库事务。提交后才广播实时通知。断线或进程故障后重新读取服务端历史。

## 私有附件

第一方账号接口使用私有工作区桶。配置 `SHADOW_WORKSPACE_BUCKET`，与 `MINIO_BUCKET` 和 `SHADOW_CREATIVE_BUCKET` 分开，禁止公共读取。项目频道与普通会话共用私有文件存储、摘要校验和配额。历史表名 `project_attachment_objects` 沿用，访问范围始终取自消息所属的频道。

- `POST /api/v1/business/channels/:channelId/messages/attachments` 使用 `multipart/form-data`。只接受 `file` 和 `message` 各一个。`file` 为 1 字节至 16 MiB，文件名不能含路径、控制字符，最多 255 个 UTF-8 字节。`message` 是不超过 32 KiB 的 JSON 文本，其中 `clientId` 为必填 UUID，可选 `content`、`threadId` 和 `replyToId`。允许只发文件。服务器确定存储位置，不接受 URL、所有者或对象键字段。
- 首次发送和同参数重试都返回 201 和当前消息。文件内容、文件名和类型均参与去重判断。写入失败后可以用原键修正并重试。相同作者在多个会话保留同一份文件时按摘要计一次存储空间。删除最后一条引用后释放配额，实际删除由存储回收任务处理。
- `GET /api/v1/business/channels/:channelId/messages/:messageId/attachments/:attachmentId` 重新检查会话和频道权限，验证完整文件后按附件下载。路径关联不匹配、被拉黑、退出私密频道或文件已删除均返回 404。存储故障或摘要不符返回 503，未发布原始对象键或免登录链接。旧客户端通过完整服务上传的 URL 附件继续使用原有媒体授权接口，不能把旧的引用直接当成私有文件。
- TypeScript 使用 `client.business.sendAttachment(channelId, {clientId}, file)` 和 `client.business.downloadAttachment(channelId, messageId, attachmentId)`。Python 分别使用 `client.business.send_attachment(channel_id, {"clientId": client_id}, filename, data)` 和 `client.business.download_attachment(channel_id, message_id, attachment_id)`。示例中的 `file` 为浏览器或 Node 的 `File`，`data` 为字节或二进制文件流。
