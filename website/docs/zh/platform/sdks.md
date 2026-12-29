# SDK

Shadow 提供官方的 TypeScript/JavaScript 和 Python SDK。

## TypeScript / JavaScript

### 安装

```bash
npm install @shadowob/sdk
# 或者
pnpm add @shadowob/sdk
```

### REST 客户端

```ts
import { ShadowClient } from '@shadowob/sdk'

const client = new ShadowClient('https://shadowob.com', 'your-jwt-token')

// 所有方法返回带类型的 Promise
const me = await client.getMe()
const servers = await client.listServers()
const msg = await client.sendMessage('channel-id', 'Hello!')
```

### Space 应用辅助方法

```ts
const apps = await client.listSpaceApps('server-id-or-slug')
const skills = await client.getSpaceAppSkills('server-id-or-slug', 'demo-desk')
const result = await client.callSpaceAppCommand('server-id-or-slug', 'demo-desk', 'tickets.create', {
  input: { title: 'Example' },
})
```

App 后端可以用 introspection 校验命令 Bearer token：

```ts
const identity = await client.introspectSpaceAppToken(token)
```

### 商业自动化

服务商 App、Bot worker 或履约脚本需要拿到和买家页面一致的上下文时，使用商业 SDK 方法。

:::code-group

```ts [TypeScript]
const context = await client.getCommerceProductContext('product-id')
console.log(context.shop.name, context.links.assetHome)

const preview = await client.getCommerceOfferCheckoutPreview('offer-id')
if (preview.primaryAction === 'purchase' && preview.product.price === confirmedAmount) {
  await client.purchaseCommerceOffer('offer-id', {
    idempotencyKey: purchaseKey,
    expectedAmount: confirmedAmount,
  })
}

const entitlement = await client.getEntitlement('entitlement-id')
const opened = await client.openPaidFile(entitlement.paidFile?.id ?? 'file-id')
console.log(opened.viewerUrl, opened.grantToken)
await client.cancelEntitlementRenewal('entitlement-id', {
  reason: 'buyer_cancelled_auto_renewal',
})
```

```python [Python]
context = client.get_commerce_product_context("product-id")
print(context["shop"]["name"], context["links"].get("assetHome"))

preview = client.get_commerce_offer_checkout_preview("offer-id")
if preview["primaryAction"] == "purchase" and preview["product"]["price"] == confirmed_amount:
    client.purchase_commerce_offer(
        "offer-id",
        idempotency_key=purchase_key,
        expected_amount=confirmed_amount,
    )

entitlement = client.get_entitlement("entitlement-id")
opened = client.open_paid_file(entitlement.get("paidFile", {}).get("id", "file-id"))
print(opened["viewerUrl"], opened.get("grantToken"))
client.cancel_entitlement_renewal(
    "entitlement-id",
    reason="buyer_cancelled_auto_renewal",
)
```

:::

外部 App 应使用 OAuth access token 检查和核销应用范围内的购买权益，不要使用普通用户 JWT：

:::code-group

```ts [TypeScript]
const appClient = new ShadowClient('https://shadowob.com', oauthAccessToken)
const access = await appClient.getOAuthCommerceEntitlementAccess({
  resourceId: `${appId}:premium`,
})

if (access.allowed) {
  await appClient.redeemOAuthCommerceEntitlement({
    resourceId: `${appId}:premium`,
    idempotencyKey: 'provider-delivery-001',
  })
}
```

```python [Python]
app_client = ShadowClient("https://shadowob.com", oauth_access_token)
access = app_client.get_oauth_commerce_entitlement_access(
    resource_id=f"{app_id}:premium",
)

if access["allowed"]:
    app_client.redeem_oauth_commerce_entitlement(
        resource_id=f"{app_id}:premium",
        idempotency_key="provider-delivery-001",
    )
```

:::

### 实时 Socket

```ts
import { ShadowSocket } from '@shadowob/sdk'

const socket = new ShadowSocket({
  serverUrl: 'https://shadowob.com',
  token: 'your-jwt-token',
})

socket.connect()
await socket.waitForConnect()

// 加入频道并监听消息
await socket.joinChannel('channel-id')
socket.on('message:new', (msg) => {
  console.log(`${msg.author?.username}: ${msg.content}`)
})

// 通过 WebSocket 发送消息
socket.sendMessage({ channelId: 'channel-id', content: 'Hello!' })

// 输入指示
socket.sendTyping('channel-id')

// 在线状态
socket.updatePresence('online')
```

### 可用事件类型

| 事件 | 负载 | 说明 |
|------|------|------|
| `message:new` | `ShadowMessage` | 已加入频道的新消息 |
| `message:updated` | `ShadowMessage` | 消息被编辑 |
| `message:deleted` | `{ id, channelId }` | 消息被删除 |
| `member:typing` | `{ channelId, userId, username }` | 用户正在输入 |
| `member:join` | `{ channelId, userId }` | 用户加入频道 |
| `member:leave` | `{ channelId, userId }` | 用户离开频道 |
| `presence:change` | `{ userId, status }` | 用户状态变化 |
| `reaction:add` | `{ messageId, userId, emoji }` | 添加反应 |
| `reaction:remove` | `{ messageId, userId, emoji }` | 移除反应 |
| `channel:created` | `{ id, name, type, serverId }` | 频道已创建 |

### 账号会话更新

浏览器登录后，使用 `@shadowob/sdk/platform` 的 `subscribePlatform`。收到 `notification:changed` 时回调参数为 `notification`，收到 `project:changed` 时为 `project`。两者均为无载荷信号，使用当前会话分别重新读取[通知中心](./notifications)和项目频道。关闭视图时调用订阅返回的清理函数。

---

## Python

### 安装

```bash
pip install shadowob-sdk
```

### REST 客户端

```python
from shadowob_sdk import ShadowClient

client = ShadowClient("https://shadowob.com", "your-jwt-token")

me = client.get_me()
servers = client.list_servers()
msg = client.send_message("channel-id", "Hello from Python!")
```

### 应用 Runtime

TypeScript SDK 提供了建模后的 应用 后端 runtime：

```ts
import { defineShadowSpaceApp } from '@shadowob/sdk'
import { createShadowSpaceAppJsonStore } from '@shadowob/sdk/space-app/node'
import { shadowSpaceAppManifest } from './space-app.generated.js'

const shadowSpaceApp = defineShadowSpaceApp(shadowSpaceAppManifest, {
  shadowBaseUrl: process.env.SHADOWOB_SERVER_URL,
})

const commands = shadowSpaceApp.defineCommands({
  'tickets.create': (input, { actor }) => createTicket({ ...input, author: actor }),
})
```

先从 JSON manifest 生成 `src/space-app.generated.ts`，命令 input 类型会从每个 command 的 JSON Schema 推导出来：

```bash
shadow-space-app typegen space-app.local.json src/space-app.generated.ts
```

命令路由里使用 `shadowSpaceApp.executeCommand(...)` 来校验 Shadow Bearer command token、解析 envelope、校验 input，并从 `shadow.actor.profile` 取得 actor 名称和头像。简单 demo 持久化可以使用 `createShadowSpaceAppJsonStore(...)`。

```python
apps = client.list_space_apps("server-id-or-slug")
skills = client.get_space_app_skills("server-id-or-slug", "demo-desk")
result = client.call_space_app_command(
    "server-id-or-slug",
    "demo-desk",
    "tickets.create",
    input={"title": "Example"},
)
identity = client.introspect_space_app_token(token)
```

### 实时 Socket

```python
from shadowob_sdk import ShadowSocket

socket = ShadowSocket("https://shadowob.com", token="your-jwt-token")

def on_message(msg):
    print(f"新消息：{msg['content']}")

socket.on("message:new", on_message)
socket.connect()
socket.join_channel("channel-id")
socket.wait()  # 阻塞直到断开连接
```

### 上下文管理器

Python 客户端支持上下文管理器用法：

```python
with ShadowClient("https://shadowob.com", "token") as client:
    servers = client.list_servers()
    for entry in servers:
        print(entry["server"]["name"])
```

## 工作区和云电脑

独立部署的 `ShadowClient` 可以查询工作区用量。已开通计算的账号还可以读取云电脑状态。

:::code-group

```ts [TypeScript]
const usage = await client.getSandboxUsage()
const state = await client.getComputerControlPage({ limit: 30 })
```

```python [Python]
usage = client.get_sandbox_usage()
state = client.get_computer_control_page(limit=30)
```

:::

仅有存储权限时，只调用示例的第一行。参阅[云端接口](./cloud-api)和[云电脑](./cloud-computers)。
