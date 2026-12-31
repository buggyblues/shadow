# Bot

Bot 是可以加入 Space 和频道的 IM 成员。管理 Bot 时用 `id`，邀请入群、提及和私信时用 `userId`，`ownerId` 指向创建者。下文路径均省略完整服务的 `/api` 前缀。

## 创建与安装

`POST /bots` 需要显示名称 `name` 和账号名 `username`。`botMode` 默认为 `private`，主人先把目标 Space 加入 `allowedServerIds`。主人或有效租户可安装 `shareable` Bot。调用方需要具备该 Space 的成员资格。

:::code-group

```ts [TypeScript]
const bot = await client.createBot({
  name: 'Help desk',
  username: 'help_desk',
  allowedServerIds: [spaceId],
})
const result = await client.addSpaceBots(spaceId, [bot.id])
if (result.failed.length) console.warn(result.failed)
```

```python [Python]
bot = client.create_bot(
    name="Help desk", username="help_desk", allowed_server_ids=[space_id]
)
result = client.add_space_bots(space_id, [bot["id"]])
if result["failed"]:
    print(result["failed"])
```

:::

`POST /servers/:id/bots` 接收 `botIds`，逐项返回 `added` 和 `failed`。安装后用 Bot 的 `userId` 加入需要接收消息的频道，公开频道也需要显式加入。私信前可用 `GET /bots/:id/chat-access` 确认权限，建会话和发消息时服务端再次校验。

## 管理

| 请求 | 用途 |
| --- | --- |
| `GET /bots` | 查询自己的 Bot。加 `includeRentals=true` 可包含租用中的 Bot。 |
| `GET /bots/:id` | 读取单个 Bot。 |
| `PATCH /bots/:id` | 修改资料、访问模式、允许的 Space 和启用开关 `enabled`。在线状态看 `status`。 |
| `DELETE /bots/:id` | 删除自己拥有的 Bot。 |
| `GET /bots/:id/dashboard` | 按所有权或有效租约读取有权查看的运行信息。 |

## 凭证与运行

只有主人的设备会话可以管理 `/bots/:id/token`。用 `GET` 查询凭证状态，`POST` 轮换并一次性返回新密钥，`DELETE` 撤销。请勿将密钥写入日志。第三方应用使用 [OAuth 代发](./platform-apps)。

Bot 运行端用 `POST /bots/:id/heartbeat` 上报心跳，通过 `GET /bots/:id/config` 获取允许访问的频道及生效策略。`GET` 和 `PUT /bots/:id/slash-commands` 用于读取和替换斜杠命令列表。

## 回复与语音策略

主人通过 `GET /bots/:id/policies` 读取已保存的配置。`GET /bots/:id/policies/effective/:channelId` 返回频道的生效策略。频道成员可读语音配置，主人或有效租户还可以读取文字策略。

`PATCH /bots/:id/policies` 每批最多接受 50 个不同目标，整批一起提交或回滚。调用时将示例中的 ID 替换为 UUID。

```json
{
  "policies": [
    { "serverId": "SPACE_ID", "mentionOnly": true },
    { "serverId": "SPACE_ID", "channelId": "CHANNEL_ID", "voice": { "autoJoin": false } }
  ]
}
```

主人可以设置 Space 默认值，主人和有效租户可以覆盖指定频道的文字策略。未填写的字段继承 Space 设置。调整语音策略需要频道管理权限。主人用 `DELETE /bots/:id/policies/:policyId` 移除覆盖项。若其中有语音设置，还需有对应频道的管理权限。运行端收到 `bot:policy-changed` 后重新拉取配置。
