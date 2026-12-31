# 项目空间与频道

一个 Ninoid 云项目对应一个讨论空间。项目 ID 决定权限边界，团队 ID 只说明归属。先用 [项目目录](./platform-services.md#项目群聊和云电脑) 选择有权访问的项目，再列频道。频道继承项目成员和角色，公开作品、评审链接和单页授权不会自动赋予群聊权限。

接口使用本站的账号会话。写操作需带与当前站点完全一致的 `Origin`。除上传附件外，含正文的请求使用 `application/json`。成功返回 200。以下路径中 `P` 代表 `/api/v1/project-services/{projectId}`，`C` 代表 `P/channels/{channelId}`。项目 ID 按单个路径段编码。默认频道 ID 固定为 `general`，其他频道、成员、消息和客户端请求 ID 使用 UUID。

[项目 IM 扩展](project-im.md)覆盖静音、投票、收藏、语音与委托等操作。[社区消息](messages.md)和私信沿用各自会话的权限。好友关系和会员等级不授予项目访问权。

## 好友邀请与单项目授权

邀请使用第一方账号设备会话。下表的 `I` 表示 `/api/v1/business/project-invitations`。项目所有者或当前空间所有者通过创作者资料取得好友的 `users.id`，发送时和接受时分别核验有效好友关系。邀请不接受邮箱、昵称、项目管理角色或自选有效期。

| 方法与路径 | 行为 |
| --- | --- |
| POST `I` | 传 `{userId,projectId,clientId}`，成功返回 201 和邀请回执。`clientId` 为客户端生成的 UUID，重试须沿用原值和载荷 |
| GET `I` | `direction=received` 为默认值，`sent` 查询本人发出记录。可指定 `projectId`、`offset` 和 `limit`，每页默认 30 条，最多 100 条。返回 `{available,items,nextOffset}`，只显示当前可用的邀请和仍有效的授权 |
| POST `I/{id}/decision` | 传 `{action}`。收件人可 `accept` 或 `decline`。所有者用 `revoke` 撤回邀请或收回授权，访客也能退出。已接受的授权独立于后续好友状态 |

待接受邀请七天后失效。接受后取得单一项目的 `viewer`，能阅读内容、在项目频道发言和下载有权访问的附件。编辑项目、管理频道、操作电脑以及进入同一空间的其他项目仍需各自的独立授权。所有者、空间和项目创建时间必须与邀请一致。撤销不影响另行授予的团队成员权限。未安装创作投影时查询返回 `available:false`，创建和接受均被拒绝，仍可按回执 ID 撤销授权。通知中心发送 [项目邀请及接受事件](notification-center.md#通知内容)。

## 成员与频道管理

| 方法与路径 | 参数 | 响应与权限 |
| --- | --- | --- |
| GET `P/members` | `after` 为上一页的 `nextCursor`。`limit` 取 1 至 100，默认 50 | `{items,nextCursor}`。成员含 `userId,name,avatarUrl,role`，头像可为空，角色为 `owner`、`editor` 或 `viewer` |
| GET `P/channels` | 无 | `{items,defaultChannelId,canManage}`。默认频道排在首位，其他频道按 `position` 排序。最多 100 个活跃频道，含默认频道 |
| POST `P/channels` | `{name,topic?}` | 返回新频道。仅所有者和编辑者可管理频道 |
| PATCH `C` | `{name?,topic?}`，至少一项 | 返回更新后的频道。将 `topic` 设为 `null` 可清空简介 |
| DELETE `C` | 无正文 | 归档并返回 `{"archived":true}`。默认频道禁止修改和归档 |

频道名去除首尾空白后需为 1 至 100 字符，不能含控制字符。同项目活跃频道名忽略大小写后不能重复。简介最长 500 字符，不能含 NUL。频道含 `id,name,topic,position,isDefault,unread,lastMessageAt`。客户端通过 `isDefault` 本地化默认频道名。空频道的 `lastMessageAt` 为 `null`。`unread` 只统计本人的阅读位置之后，其他成员发出且尚未撤回的消息。

## 消息、回复与提及

以下 `M` 代表 `C/messages`。所有项目成员均可阅读、发言和表态，包括查看者。

| 方法与路径 | 行为 |
| --- | --- |
| GET `M` | 默认返回最近 50 条消息。`before`、`after`、`around` 最多传一个消息 UUID，分别用于加载更早、更新或指定消息附近的记录 |
| POST `M` | 传 `clientId` 和 `content`，可选 `replyToId`、`mentionUserIds`、`reference`。返回完整消息 |
| PATCH `M/{messageId}` | 仅作者可传 `{content,revision}`。版本从 1 开始，正文实际变化后递增。回复、提及、画布引用均在发送时确定 |
| DELETE `M/{messageId}` | 作者或项目所有者可撤回。无正文。保留原 ID 和顺序，返回 `deleted:true`、正文为空的占位消息 |
| PUT 或 DELETE `M/{messageId}/reactions/{emoji}` | 分别为添加和移除自己的表态。无正文，重复请求幂等。返回完整消息 |
| PUT 或 DELETE `M/{messageId}/pin` | 所有者或编辑者可置顶或取消置顶。无正文，按本人权限校验，重复请求幂等。返回完整消息 |
| POST `M/attachments` | 上传一个非空文件和消息，返回完整消息。单文件上限 16 MiB |
| GET `M/{messageId}/attachments/{attachmentId}` | 按当前项目权限下载原始字节，不返回对象存储地址 |
| PUT `C/read` | 传 `{"through":"消息 UUID"}`，将当前用户在此频道的阅读位置推进至该条消息，返回 `{changed}`。重复或较早的水位不会回退 |

`GET M` 返回 `{items,nextCursor,nextAfter}`，每页按发送顺序排列。`nextCursor` 传给 `before`，`nextAfter` 传给 `after`，对应方向无更多消息时为 `null`。从通知定位时，先以 `around` 加载目标附近的内容，按消息 ID 去重。只对用户实际看到的位置发阅读回执。定位失败或权限被撤销时清空旧视图。

正文去除首尾空白后为 1 至 8000 字符，不能含 NUL。每次发送分配一个 `clientId`，重试沿用同一 ID 和原始输入，包括提及列表的顺序。同一作者在同一频道重放相同输入会得到消息当前状态，即使后来编辑或撤回过。相同 ID 配合不同输入返回 409。

`replyToId` 须为本频道中未撤回的消息。`mentionUserIds` 如提供须含 1 至 20 个不重复的项目成员 UUID。没有提及时省略该字段。文本中的 @ 名字本身不创建提醒。回复和提及指向同一用户时只发送一条回复提醒，提及或回复自己不会产生通知。

`reference` 可包含 `pageId` 和可选的 `nodeId`。两个字段均须匹配 `^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,299}$`，且实际指向当前项目中的页面和节点。目标失效后读取时返回 `null`。表态支持 👍、❤️、🎉、👀、😂、✅、🔥、🙏，路径中的表情使用 UTF-8 百分号编码。

```json
{
  "id": "450e8400-e29b-41d4-a716-446655440001",
  "authorId": "450e8400-e29b-41d4-a716-446655440002",
  "name": "林",
  "content": "请看这版分镜。",
  "createdAt": "2026-12-24T10:00:00.000Z",
  "channelId": "general",
  "revision": 1,
  "editedAt": null,
  "deleted": false,
  "isPinned": false,
  "threadRootId": "450e8400-e29b-41d4-a716-446655440001",
  "replyCount": 0,
  "attachments": [],
  "replyToId": null,
  "mentionUserIds": ["450e8400-e29b-41d4-a716-446655440003"],
  "mentions": [{ "userId": "450e8400-e29b-41d4-a716-446655440003", "name": "青" }],
  "reference": { "pageId": "story", "nodeId": "frame-2" },
  "reactions": [{ "emoji": "👍", "count": 1, "mine": true }]
}
```

`mentions` 和 `mentionUserIds` 只包含仍有权限的成员，可直接用姓名展示。频道阅读和[通知中心](./notification-center.md)的已读状态独立。普通群聊只累计频道未读。Socket.IO 的 `project:changed` 为无载荷信号。客户端收到后按当前权限重新获取项目、频道和可见消息，断线重连或窗口恢复可见时也应重新同步。

## 搜索、置顶与回复串

`GET M` 在完整频道之外还支持三种视图。每次最多选择一种，可同时使用 `before` 或 `after` 翻页。切换视图时清空旧游标。只有完整频道允许 `around`。从搜索结果或置顶列表跳转到原消息时，先移除筛选再使用 `around`。

| 参数 | 范围 |
| --- | --- |
| `q` | 去除首尾空白后为 1 至 128 字符，不能含 NUL。按正文和附件文件名执行不区分大小写的字面子串匹配，百分号和下划线不代表通配符 |
| `pinned=true` | 仅看仍然可见的置顶消息。消息字段 `isPinned` 表示当前是否置顶 |
| `thread` | 传根消息或任意一条回复的 UUID。返回同一回复串的消息，顺序和分页与完整频道一致 |

每条消息都有 `threadRootId`。根消息指向自身，后续回复沿用该根 ID。`replyCount` 为整条回复串中未撤回的回复总数。筛选结果不代表已经读过期间的全部频道消息，不应自动将阅读位置推进到最新命中项。

## 附件上传和下载

上传采用 `multipart/form-data`。表单只需两个字段，`file` 为单个非空二进制文件，`message` 为包含 `clientId` 的 JSON 字符串。可附带文字、回复、提及与画布引用。文字可省略或为空。文件名最长 255 个 UTF-8 字节，不能包含路径或控制字符。浏览器会自动设置带分隔符的 Content-Type。使用 SDK 上传时直接传文件，无需 Base64 编码。

消息的 `attachments` 为数组。每项包含 `id`（UUID）、`filename`、`contentType`、`size`（字节数）。没有附件时返回空数组。下载时带上项目、频道、消息与附件 ID。服务端检查当前访问权限后以 `application/octet-stream` 返回内容，同时提供 `Content-Length`、`Content-Disposition` 和 `Cache-Control: private, no-store`。保存文件前使用客户端选定的本地目录，禁止直接执行来自消息的内容。

## SDK

示例中的 `client` 为已经登录的 `ShadowPlatformClient`。发送失败时保留本次生成的请求 ID。

```ts
const channels = await client.listProjectChannels(projectId)
const channelId = channels.defaultChannelId
const page = await client.projectChannelMessages(projectId, channelId)
const input = { clientId: crypto.randomUUID(), content: '第二版已上传。' }
const message = await client.sendProjectChannelMessage(projectId, channelId, input)
await client.editProjectChannelMessage(projectId, channelId, message.id, {
  content: '第二版已上传，请查看分镜。',
  revision: message.revision,
})
```

```python
from uuid import uuid4

channel_id = client.list_project_channels(project_id)["defaultChannelId"]
page = client.project_channel_messages(project_id, channel_id)
request_id = str(uuid4())
message = client.send_project_channel_message(project_id, channel_id, request_id, "第二版已上传。")
client.edit_project_channel_message(
    project_id, channel_id, message["id"], "第二版已上传，请查看分镜。", message["revision"]
)
```

以下示例接收浏览器选择的 `File` 或本地文件流。上传重试时复用同一请求 ID、文件和消息内容。下载流可直接交给保存流程。

```ts
const requestId = crypto.randomUUID()
const post = await client.sendProjectChannelAttachment(projectId, channelId, { clientId: requestId }, file)
const attachment = post.attachments[0]
if (attachment) {
  const response = await client.downloadProjectChannelAttachment(
    projectId, channelId, post.id, attachment.id
  )
  await response.body?.pipeTo(destination)
}
const thread = await client.projectChannelMessages(projectId, channelId, { thread: post.id })
```

```python
request_id = str(uuid4())
with open("story.bin", "rb") as source:
    post = client.send_project_channel_attachment(
        project_id, channel_id, request_id, "story.bin", source
    )
attachment = post["attachments"][0]
with open("local-copy.bin", "xb") as destination:
    for chunk in client.download_project_channel_attachment(
        project_id, channel_id, post["id"], attachment["id"]
    ):
        destination.write(chunk)
hits = client.project_channel_messages(project_id, channel_id, q="story.bin")
```

## 失败处理与发布

- 400 对应 `INVALID_REQUEST`。检查 UUID、互斥游标、长度与正文格式。未登录返回 401，权限不足或请求来源不匹配返回 403。
- 404 对应 `PROJECT_OR_RESOURCE_UNAVAILABLE`。请重新获取可访问项目和频道。无权限、跨项目引用、频道归档或目标不存在都可能触发。
- 409 对应 `CHANNEL_NAME_CONFLICT`、`CHANNEL_LIMIT_REACHED`、`DEFAULT_CHANNEL_PROTECTED`、`CLIENT_ID_CONFLICT` 或 `MESSAGE_REVISION_CONFLICT`。编辑冲突时重新加载消息，由用户决定如何处理本地草稿。
- 413 对应 `ATTACHMENT_TOO_LARGE` 或 `STORAGE_QUOTA_EXCEEDED`。减少文件大小或释放存储配额。附件存储不可用返回 503 和 `STORAGE_UNAVAILABLE`。
- 415 表示请求正文格式不受支持。429 时应降低请求频率。503 时项目服务暂不可用。

切换多频道数据库结构前先停止旧版账号服务，按顺序执行迁移并启动同版本服务。自迁移 `0146` 起，旧查询不能直接读取新库。避免混合运行，回滚时将服务与数据库恢复到匹配版本。
