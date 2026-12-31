# 统一通知中心

Studio 和 Hub 通过虾豆共享账号通知，统一使用 `/api/v1/notification-center`。每条通知有独立 UUID，按当前会话和资源权限读取。中心从启用后的真实事件开始记录，不迁移历史通知。普通项目群聊只累计[频道未读](./project-channels.md)，回复和明确提及才生成提醒。通知中心已读、频道阅读位置和审批处理状态各自独立。

通知用于定位和提醒。通过[好友操作](contacts.md)、[私信](conversation-events.md)和[订单](merchant.md)接口获取最新状态，每次操作都重新检查权限。待处理申请撤回后不再显示。拉黑期间双方无法通过通知读取私信内容。

## 读取和标记

使用本站的一方账号会话，禁止在请求中附加 Bearer 令牌。写入要求同源 `Origin`、`Content-Type: application/json` 和有效的 JSON 正文。以下 `N` 代表 `/api/v1/notification-center`。成功均返回 200。

| 方法与路径 | 请求 | 返回 |
| --- | --- | --- |
| GET `N` | `limit` 默认为 20，取值 0 至 50。`unreadOnly` 可为 `true` 或 `false`，默认 `false`。`cursor` 传上一页的 `nextCursor` | `{items,nextCursor,unreadCount,watermark}`。按新到旧排列，`nextCursor` 为 `null` 表示已到末页 |
| GET `N?limit=0` | 可带 `unreadOnly`，禁止传 `cursor` | 只查未读总数，`items` 为空数组，`nextCursor` 与 `watermark` 均为 `null` |
| PUT `N/{id}/read` | 必须传空对象 `{}` | 仅标记该通知，返回 `{updated,unreadCount}`。重复标记返回 `updated:0` |
| PUT `N/read-all` | `{"through":"服务端签发的 watermark"}` | 返回本次更新条数 `updated` 和当前未读总数 `unreadCount`。不会标记获取水位之后新增的提醒 |

`unreadCount` 是当前可见的全部未读数量。`watermark` 仅在首页、`limit > 0` 且有未读时返回有效值。用户选择“全部已读”时使用其所见首页的水位。服务端在写入前重新核对权限。水位为空时禁用该操作。分页游标和水位均为绑定会话的服务端令牌，不能互换，不能自行构造或跨会话复用。游标还绑定 `unreadOnly`，修改筛选条件时从首页开始。

## 通知内容

每条记录含 `id,source,kind,createdAt,read,actorName,title,preview,target`。时间使用 ISO 8601。`preview` 可为空。根据 `target.type` 构造本站链接，打开时重新鉴权。缺少对应原生页面时可以只显示摘要。只有 `pending` 状态的申请可进入审批流程。

| 来源 | 事件 `kind` | 目标 `target` |
| --- | --- | --- |
| `project` | `project.mention`、`project.reply` | `type:project`，包含 `projectId,channelId,channelName,messageId`。预览最多 140 字符 |
| `community` | `creator.followed` | `type:creator`，包含 `handle` |
| `community` | `note.liked`、`note.commented`、`comment.replied`、`note.rated` | `type:note`，包含 `noteId` 和可选 `commentId` |
| `account` | `dm.message`、`message.mention`、`message.reply` | `type:message`，包含 `channelId,messageId,serverId,threadId`，后两项允许为空 |
| `account` | `project.invited`、`project.accepted` | `type:projectInvitation`，包含 `projectId,invitationId`。仅显示当前可处理的[邀请](project-channels.md#好友邀请与单项目授权)及有效授权 |
| `account` | `friend.requested` | `type:friendRequest`，包含 `requestId` |
| `account` | `server.join_requested`、`server.join_approved`、`server.join_rejected` | `type:serverRequest`，包含 `serverId,requestId,status` |
| `account` | `channel.join_requested`、`channel.join_approved`、`channel.join_rejected` | `type:channelRequest`，包含 `serverId,channelId,requestId,status` |
| `account` | `order.paid`、`order.shipped` | `type:order`，包含 `orderId` |

项目通知可跳转至 `/cloud?tab=chat&project={projectId}&channel={channelId}&message={messageId}`，查询参数须逐个编码。按 `around` 拉取该消息并检查可访问性，不能用通知 UUID 作为消息 ID。审批状态取 `pending`、`approved`、`rejected`，查看通知不代表批准申请。

## 实时同步与 SDK

Socket.IO 只用无载荷的 `notification:changed` 提示重新读取。铃铛收起时使用 `limit=0`，打开后加载首页。合并短时间内的连续刷新，并在重新连接或页面恢复可见时重新获取数据。`project:changed` 单独用于刷新项目讨论。

```ts
import { ShadowPlatformClient, subscribePlatform } from '@shadowob/sdk/platform'

const client = new ShadowPlatformClient()
const { unreadCount } = await client.listNotifications(undefined, { limit: 0 })
const page = await client.listNotifications(undefined, { unreadOnly: true })
const markOne = (id: string) => client.readNotification(id)
const markAll = () => page.watermark ? client.readNotifications(page.watermark) : undefined
const stop = subscribePlatform((reason) => {
  if (['notification', 'connect', 'visible'].includes(reason)) refreshCenter()
}, clearSession)
// 离开页面时调用 stop()
```

```python
# client 是当前账号已登录的 ShadowPlatformClient
unread = client.list_notifications(limit=0)["unreadCount"]
page = client.list_notifications(unread_only=True)

def mark_one(item):
    return client.read_notification(item["id"])

def mark_all():
    if page["watermark"]:
        return client.read_notifications(page["watermark"])
```

## 接入新的事件来源

云电脑或托管 Bot 的故障和待人工处理事件，须有稳定事件 ID、真实发生时间、能按当前用户重新验证的访问权限，以及可实际打开的处理目标，才接入中心。不要根据实例临时状态或最后活跃时间推断故障。已读操作只修改提醒状态，不能执行重试、审批、授权或其他业务动作。

## 错误

无效参数、重复查询参数、游标或水位不匹配返回 400。未登录返回 401，来源不匹配返回 403。目标丢失或无权访问时返回 404。请求过大返回 413，写入类型不正确返回 415，限流返回 429，服务未就绪返回 503。遇到失效游标时丢弃当前页并重新获取首页，禁止自动重放全部已读操作。
