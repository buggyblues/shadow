# 画布实时状态

每张共享画布以 `shareId`（UUID）区分房间。实时状态用于显示同页协作者、光标、选中节点、拖动预览和文字插入点。状态只在创作服务进程内短暂保存，不修改文档、版本、撤销栈或项目成员权限。实际编辑仍走原有画布复制协议。多实例部署需保证同一房间的 HTTP 与 WebSocket 请求落在同一进程，当前没有跨实例转发。

## 接入方式

| 入口 | 用途 |
| --- | --- |
| `GET /api/v1/canvas-shares/{shareId}/presence/stream` | 浏览器在当前 HTTPS 站点上发起 WSS 升级，只声明子协议 `ninoid.canvas-presence.v1`。首次收到 `snapshot` 后再发送状态。 |
| `POST /api/v1/canvas-shares/{shareId}/presence` | 旧客户端和第一方 HTTP SDK 使用 JSON 交换当前状态，成功返回 `{"people":[…]}`。与前述流共用房间。 |

使用[统一账号](platform-services.md)的当前站点会话。服务端根据有效的项目权限或页面授权判断访问。浏览器自动提供同源 Origin 和 HttpOnly Cookie，流不接受 Authorization、查询串凭据或跨站连接。用户 ID、名称、头像和角色由服务端填充。客户端应在切页、退出和连接关闭时清空本地名单。

## 状态格式

单次 `state` 或 HTTP 请求完整替换该会话之前的临时状态。省略字段会清除相应展示。所有坐标均为画布空间有限数值，范围为 −1,000,000 到 1,000,000。作用域 `scope` 最长 200 个 UTF-16 码元，允许空串。节点 ID 长度为 1 到 200，SDK 在两种传输中使用相同限制。

| 可选字段 | 格式和语义 |
| --- | --- |
| `status` | `active` 或 `idle`，省略时取 `active`。客户端判断是否空闲。 |
| `pointer` | `{x, y, scope}`。只在匹配的作用域绘制。 |
| `view` | `{x, y, zoom, selection}`。缩放为 0.001 到 4，选择最多 64 个节点。 |
| `caret` | `{node, field, offset}`。`field` 为 `title` 或 `body`，偏移为 0 至 150000 的整数，帧中不传编辑文本。 |
| `activity` | `{kind, scope, nodes, delta?}`。`kind` 为 `selecting`、`dragging`、`editing` 或 `resizing`。`nodes` 含 1 至 64 个节点，服务端去重。仅拖动和调整大小保留 `delta: {x, y}`。 |

`people` 中的每一项包含 `id`、`name`、可为 `null` 的 `avatarUrl`、`role`、`status` 和有效的临时字段。`owner` 和 `editor` 可共享上述字段。`viewer` 只共享在线状态和指针。旧 HTTP 版本可能不返回 `role` 和 `status`。显示信息不得作为写权限依据。

同一用户在多窗口中只显示一次，优先显示活跃窗口，再按最后一次状态变化选择。心跳不会抢占活动窗口。每房间最多 96 个会话，每账号每房间最多 8 个。15 秒无状态或心跳的会话由定期扫描回收。

## WebSocket 文本帧

客户端仅发送两类 JSON 文本帧。约束包括单帧最多 64 KiB、令牌桶上限 50 帧、每秒补充 30 帧。高频指针移动可合并为最后一个位置。连接空闲时由应用在 15 秒内发送 `ping` 续期。

```json
{"type":"state","state":{"status":"active","pointer":{"x":120,"y":54,"scope":"scene"},"activity":{"kind":"dragging","scope":"scene","nodes":["node-4"],"delta":{"x":5,"y":-2}}}}
```

```json
{"type":"ping"}
```

服务端按连接顺序发送三类帧。`snapshot` 覆盖全部名单，包含当前用户。`patch` 在约 33 ms 内合并变化，先移除 `removed` 中的账号，再按 ID 整项替换 `people` 中的账号。`pong` 仅确认续期。连接间不共享补丁序列，重新连接后从新快照开始。

```json
{"type":"snapshot","people":[{"id":"u1","name":"小林","avatarUrl":null,"role":"editor","status":"active"}]}
```

```json
{"type":"patch","people":[{"id":"u1","name":"小林","avatarUrl":null,"role":"editor","status":"idle"}],"removed":["u2"]}
```

```json
{"type":"pong"}
```

服务端约每 3 秒复查会话、角色和项目归属，授权租约最长 5 秒，且不超过账号会话有效期。HTTP 分别对每次请求鉴权。握手失败时浏览器可能只报告连接异常。

| 结果 | 客户端处理 |
| --- | --- |
| HTTP 400、流 1008 或 1009 | 检查字段、二进制帧、速率及大小，修正后再发送。 |
| HTTP 401、403、404 或流 4401、4403、4404 | 清空名单，重新检查登录状态与页面访问权。 |
| 流 4000、4410 | 会话闲置过期、租约失效或权限与资料发生变化。重新确认页面可访问后再建立新流。 |
| HTTP 429、503 或流 4429、1013、1011 | 限流、容量不足、接收端积压或服务异常。清空旧状态，由应用决定何时重试。 |
| 流 4002 | 浏览器 SDK 收到了无效子协议、首帧或内容，已主动关闭连接。 |

## SDK

### TypeScript 浏览器

`openCanvasPresence` 固定使用当前 HTTPS 站点，返回 `send` 和 `close`。首次快照前、连接已关闭或发送积压时 `send` 返回 `false`，SDK 不缓存重发。应用负责心跳、页面切换和重连。

```ts
import {
  applyCanvasPresenceFrame,
  type CanvasPresencePerson,
  openCanvasPresence,
} from '@shadowob/sdk/platform'

function watchPage(shareId: string) {
  const roster = new Map<string, CanvasPresencePerson>()
  const stream = openCanvasPresence(
    shareId,
    frame => applyCanvasPresenceFrame(roster, frame),
    () => roster.clear(),
  )
  return {
    roster,
    move: (x: number, y: number, scope: string) =>
      stream.send({ type: 'state', state: { pointer: { x, y, scope } } }),
    ping: () => stream.send({ type: 'ping' }),
    close: () => stream.close(),
  }
}
```

### 同源 HTTP

使用已登录的第一方 `ShadowPlatformClient`。每个窗口或调用会话生成一次 `session` UUID 并重复使用。结束时发送同一个 UUID 和 `leave: true`，此请求返回空名单，仅移除该 HTTP 会话。WebSocket 会话使用 `close()` 单独结束。避免在同一窗口同时维持两种传输。

```ts
import { ShadowPlatformClient } from '@shadowob/sdk/platform'

const client = new ShadowPlatformClient()
const session = crypto.randomUUID()
await client.exchangeCanvasPresence(shareId, { session, status: 'active' })
await client.exchangeCanvasPresence(shareId, { session, leave: true })
```

```python
from uuid import uuid4

from shadowob_sdk import ShadowPlatformClient


def sample_page(client: ShadowPlatformClient, share_id: str):
    session = str(uuid4())
    try:
        return client.exchange_canvas_presence(share_id, {
            "session": session,
            "pointer": {"x": 120, "y": 54, "scope": "scene"},
        })["people"]
    finally:
        client.exchange_canvas_presence(share_id, {"session": session, "leave": True})
```

Python 提供 `encode_canvas_presence_frame`、`parse_canvas_presence_frame` 和 `apply_canvas_presence_frame` 用于协议数据处理，网络访问走上述第一方 HTTP 会话。TypeScript 对应函数为 `encodeCanvasPresenceFrame`、`parseCanvasPresenceFrame` 和 `applyCanvasPresenceFrame`。两端在发送前校验字段与数值边界，解码后按完整成员记录更新名单。
