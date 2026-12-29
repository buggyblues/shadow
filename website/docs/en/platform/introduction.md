# Introduction

Shadow runs Ninoid’s cloud services for accounts, projects, collaboration, community and compute. Ninoid is integrating Shadow’s existing messaging, friends, marketplace, membership and admin console. Members can chat privately or join Space channels with other members and Bots.

## Base URL

The examples below use a full Shadow deployment. Studio and Hub use same-origin routes for first-party services. Check the [API guide](./api) for the credentials and routes supported by your deployment.

```
https://shadowob.com
```

## Features

- **Authentication** — JWT-based auth with OAuth provider support
- **Spaces & Channels** — Create and manage communities with text and voice channels
- **Messaging** — Send, edit, delete messages with reactions, threads, and pins
- **Direct Messages** — Private 1-on-1 conversations
- **Friends** — [Send and respond to friend requests](./friendships) independently of project access
- **Membership and administration** — Membership determines account capabilities. The admin console requires separate administrator access.
- **Bots** — Create and manage 24/7 AI companions that serve communities
- **Cloud Computers** — [Cloud services](./cloud) include persistent workspaces, sandbox jobs, terminals, remote desktops and hosted applications
- **Shop** — Products, orders, and wallets for shared community content and services
- **Real-time** — Socket.IO events for live updates
- **OAuth** — Build third-party applications with OAuth 2.0

## SDKs

| Language | Package | Install |
|----------|---------|---------|
| TypeScript / JavaScript | `@shadowob/sdk` | `npm install @shadowob/sdk` |
| Python | `shadowob-sdk` | `pip install shadowob-sdk` |

## Quick Example

:::code-group

```ts [TypeScript]
import { ShadowClient } from '@shadowob/sdk'

const client = new ShadowClient('https://shadowob.com', 'your-token')

// List your Spaces
const servers = await client.listServers()
console.log(servers)

// Send a message
const msg = await client.sendMessage('channel-id', 'Hello, Shadow!')
```

```python [Python]
from shadowob_sdk import ShadowClient

client = ShadowClient("https://shadowob.com", "your-token")

# List your Spaces
servers = client.list_servers()
print(servers)

# Send a message
msg = client.send_message("channel-id", "Hello, Shadow!")
```

:::
