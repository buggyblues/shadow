# 简介

虾豆是 Ninoid 的云端服务，负责账号、云项目、协作、社区和计算。IM、好友、商城、会员和管理后台全部保留，分阶段接入 Ninoid。成员可以私聊，也可以在 Space 频道中与其他成员和 Bot 一起讨论。

## 基础 URL

下方示例使用虾豆完整服务。Studio 和 Hub 通过同源路径访问第一方服务。请根据[接口说明](./api)核对当前部署开放的路由和凭据。

```
https://shadowob.com
```

## 功能概览

- **认证** — 基于 JWT 的认证，支持 OAuth 第三方登录
- **Space 与频道** — 创建和管理社区、文字频道和语音频道
- **消息** — 发送、编辑、删除消息，支持表情反应、线程和置顶
- **私信** — 一对一私密对话
- **好友** — [发送和处理好友申请](./friendships)，好友关系不授予项目权限
- **会员与管理** — 会员等级决定可用能力，管理后台单独校验管理员权限
- **Bot** — 创建和管理为社区 7/24 小时服务的 AI 搭子
- **云电脑** — [云端服务](./cloud)提供持久工作区、沙盒任务、终端、远程桌面和应用托管
- **商店** — 围绕社区分享内容和服务提供商品、订单和钱包能力
- **实时通信** — 基于 Socket.IO 的实时事件推送
- **OAuth** — 使用 OAuth 2.0 构建第三方应用

## SDK

| 语言 | 包名 | 安装方式 |
|------|------|---------|
| TypeScript / JavaScript | `@shadowob/sdk` | `npm install @shadowob/sdk` |
| Python | `shadowob-sdk` | `pip install shadowob-sdk` |

## 快速示例

:::code-group

```ts [TypeScript]
import { ShadowClient } from '@shadowob/sdk'

const client = new ShadowClient('https://shadowob.com', 'your-token')

// 列出你的 Space
const servers = await client.listServers()
console.log(servers)

// 发送消息
const msg = await client.sendMessage('channel-id', 'Hello, Shadow!')
```

```python [Python]
from shadowob_sdk import ShadowClient

client = ShadowClient("https://shadowob.com", "your-token")

# 列出你的 Space
servers = client.list_servers()
print(servers)

# 发送消息
msg = client.send_message("channel-id", "Hello, Shadow!")
```

:::
