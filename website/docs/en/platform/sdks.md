# SDKs

Shadow provides official SDKs for TypeScript/JavaScript and Python.

## TypeScript / JavaScript

### Installation

```bash
npm install @shadowob/sdk
# or
pnpm add @shadowob/sdk
```

### REST Client

```ts
import { ShadowClient } from '@shadowob/sdk'

const client = new ShadowClient('https://shadowob.com', 'your-jwt-token')

// All methods return typed promises
const me = await client.getMe()
const servers = await client.listServers()
const msg = await client.sendMessage('channel-id', 'Hello!')
```

### Space App Helpers

```ts
const apps = await client.listSpaceApps('server-id-or-slug')
const skills = await client.getSpaceAppSkills('server-id-or-slug', 'demo-desk')
const result = await client.callSpaceAppCommand('server-id-or-slug', 'demo-desk', 'tickets.create', {
  input: { title: 'Example' },
})
```

Space App backends can validate command Bearer tokens with:

```ts
const identity = await client.introspectSpaceAppToken(token)
```

### Commerce Automation

Use commerce SDK methods when a provider app, Bot worker, or fulfillment script needs the same
context the buyer sees in Shadow.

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

External apps should check and redeem app-scoped purchases with an OAuth access token, not a normal
user JWT:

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

### Real-time Socket

```ts
import { ShadowSocket } from '@shadowob/sdk'

const socket = new ShadowSocket({
  serverUrl: 'https://shadowob.com',
  token: 'your-jwt-token',
})

socket.connect()
await socket.waitForConnect()

// Join a channel and listen for messages
await socket.joinChannel('channel-id')
socket.on('message:new', (msg) => {
  console.log(`${msg.author?.username}: ${msg.content}`)
})

// Send messages via WebSocket
socket.sendMessage({ channelId: 'channel-id', content: 'Hello!' })

// Typing indicators
socket.sendTyping('channel-id')

// Presence
socket.updatePresence('online')
```

### Available Event Types

| Event | Payload | Description |
|-------|---------|-------------|
| `message:new` | `ShadowMessage` | New message in joined channel |
| `message:updated` | `ShadowMessage` | Message was edited |
| `message:deleted` | `{ id, channelId }` | Message was deleted |
| `member:typing` | `{ channelId, userId, username }` | User is typing |
| `member:join` | `{ channelId, userId }` | User joined channel |
| `member:leave` | `{ channelId, userId }` | User left channel |
| `presence:change` | `{ userId, status }` | User status change |
| `reaction:add` | `{ messageId, userId, emoji }` | Reaction added |
| `reaction:remove` | `{ messageId, userId, emoji }` | Reaction removed |
| `channel:created` | `{ id, name, type, serverId }` | Channel created |

### Account session updates

Use `subscribePlatform` from `@shadowob/sdk/platform` in the signed-in browser. The callback receives `notification` for `notification:changed` and `project` for `project:changed`. Both events have no payload. Reload the [notification center](./notifications) or current project channels with the active session. Call the returned cleanup function when the view closes.

---

## Python

### Installation

```bash
pip install shadowob-sdk
```

### REST Client

```python
from shadowob_sdk import ShadowClient

client = ShadowClient("https://shadowob.com", "your-jwt-token")

me = client.get_me()
servers = client.list_servers()
msg = client.send_message("channel-id", "Hello from Python!")
```

### App Runtime

The TypeScript SDK includes a modeled backend runtime for App implementations:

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

Generate `src/space-app.generated.ts` from the JSON manifest so command input types are inferred from each command's JSON Schema:

```bash
shadow-space-app typegen space-app.local.json src/space-app.generated.ts
```

Use `shadowSpaceApp.executeCommand(...)` in the command route to validate Shadow Bearer command tokens, parse the envelope, validate input, and expose actor names/avatars from `shadow.actor.profile`. Use `createShadowSpaceAppJsonStore(...)` for simple file-backed demo persistence.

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

### Real-time Socket

```python
from shadowob_sdk import ShadowSocket

socket = ShadowSocket("https://shadowob.com", token="your-jwt-token")

def on_message(msg):
    print(f"New message: {msg['content']}")

socket.on("message:new", on_message)
socket.connect()
socket.join_channel("channel-id")
socket.wait()  # Block until disconnected
```

### Context Manager

The Python client supports context manager usage:

```python
with ShadowClient("https://shadowob.com", "token") as client:
    servers = client.list_servers()
    for entry in servers:
        print(entry["server"]["name"])
```

## Method Name Mapping

The Python SDK uses `snake_case` method names that map 1-to-1 to the TypeScript `camelCase` methods:

| TypeScript | Python |
|------------|--------|
| `getMe()` | `get_me()` |
| `listServers()` | `list_servers()` |
| `sendMessage()` | `send_message()` |
| `getServerChannels()` | `get_server_channels()` |
| `createChannel()` | `create_channel()` |
| `sendFriendRequest()` | `send_friend_request()` |
| `browseListings()` | `browse_listings()` |
| `createProduct()` | `create_product()` |

## Workspaces and cloud computers

Use an authenticated standalone `ShadowClient` to check workspace usage. Compute-enabled accounts can also read the computer list.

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

For a storage-only account use the first line of each example. See [Cloud APIs](./cloud-api) and [Cloud computers](./cloud-computers).
