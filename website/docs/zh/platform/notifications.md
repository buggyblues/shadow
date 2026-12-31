# 统一通知中心

同一个 Ninoid 账号在 Hub 和 Studio 中共享通知。项目回复、明确提及、社区互动、私信、好友申请、加入审批和订单进展统一在这里查看。普通项目群聊只计入各频道的未读数。查看通知不会推进频道阅读位置，也不会自动批准申请。

## 使用账号会话

使用当前站点的账号会话。浏览器客户端从 `@shadowob/sdk/platform` 导入 `ShadowPlatformClient`。写入使用与当前站点一致的 `Origin` 和 `application/json` 正文。此接口不接受 CLI 的个人访问令牌。

| 方法与路径 | 行为 |
| --- | --- |
| GET `/api/v1/notification-center` | 按新到旧返回 `items,nextCursor,unreadCount,watermark` |
| GET `/api/v1/notification-center?limit=0` | 仅取未读总数，适合收起时的铃铛。此模式不能传 `cursor` |
| PUT `/api/v1/notification-center/{id}/read` | 传 `{}`，标记这条通知已读。路径中的 ID 是独立通知 UUID |
| PUT `/api/v1/notification-center/read-all` | 传 `{"through":"首页返回的 watermark"}`，只处理该水位及之前的可见提醒 |

列表 `limit` 默认为 20，每页最多 50 条。只看未读可传 `unreadOnly=true`。翻页时将 `nextCursor` 原样传给 `cursor`。更换会话或筛选条件时重新加载首页。首页在有未读且 `limit` 大于零时提供 `watermark`。水位为空时禁用全部已读。写入成功返回 `{updated,unreadCount}`，重复标记返回 `updated:0`。

## 消息和目标

每条通知含 `id,source,kind,createdAt,read,actorName,title,preview,target`。使用 `target.type` 选择要打开的页面，再按当前权限读取目标。失去权限时应移除本地预览。

| 来源 | 典型事件 | 目标 |
| --- | --- | --- |
| `project` | `project.mention`、`project.reply` | `project`。使用 `projectId,channelId,messageId` 定位群聊消息 |
| `community` | 关注、点赞、评论、回复和评分 | `creator` 或 `note`。使用 `handle` 或 `noteId`，评论可包含 `commentId` |
| `account` | 私信、提及和回复 | `message`。包含 `channelId,messageId`，`serverId,threadId` 可为空 |
| `account` | 好友请求、空间和频道加入审批 | `friendRequest`、`serverRequest`、`channelRequest`。只有待审核申请允许处理 |
| `account` | 付款、发货 | `order`。包含 `orderId` |

[实时事件](./websocket) `notification:changed` 不带载荷。收到信号或重新连接时重新读取列表或数量。`project:changed` 只用于刷新项目和频道。

## TypeScript

```ts
import { ShadowPlatformClient } from '@shadowob/sdk/platform'

const client = new ShadowPlatformClient()
const badge = await client.listNotifications(undefined, { limit: 0 })
const page = await client.listNotifications(undefined, { unreadOnly: true })
if (page.nextCursor) {
  await client.listNotifications(page.nextCursor, { unreadOnly: true })
}

// 仅在用户选择相应操作时调用
const readOne = (id: string) => client.readNotification(id)
const readAll = () => page.watermark ? client.readNotifications(page.watermark) : undefined
```

## Python

使用当前用户已登录的 `ShadowPlatformClient` 实例，每个账号使用独立会话。

```python
badge = client.list_notifications(limit=0)
page = client.list_notifications(unread_only=True)
if page["nextCursor"]:
    client.list_notifications(page["nextCursor"], unread_only=True)

def read_one(item):
    return client.read_notification(item["id"])

def read_all():
    if page["watermark"]:
        return client.read_notifications(page["watermark"])
```

游标或水位无效时返回 400，重新请求首页后由用户决定是否继续。未登录返回 401，来源校验失败返回 403，目标不可用返回 404，触发限流返回 429。
