# 平台应用

应用可以使用授权用户在本应用中创建的 Bot 代发消息。先注册应用并完成 [OAuth 授权码流程](./oauth)，将客户端密钥和访问令牌保存在应用服务端。把 `apiOrigin` 配置为可信的服务地址，下面的函数在应用服务端使用当前授权用户的 `accessToken`。

```ts
async function call(path: string, body: Record<string, string>) {
  const response = await fetch(new URL(path, apiOrigin), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}
```

## 创建 Bot

申请 `bots:create` 权限。把返回的 `id`、`userId` 与授权用户、来源应用一同保存。换一个用户或应用授权后无法操作这个 Bot。

```ts
const bot = await call('/api/oauth/bots', { name: '客服' })
```

## 以 Bot 身份发送

请主人在目标 Space [安装 Bot](./bots)，再把它的 `userId` 加入频道。应用使用 `bots:manage` 权限和已经保存的资源 `id` 代发。授权用户需要有权访问频道，Bot 需要已启用并有权在该频道发消息。

```ts
await call(`/api/oauth/bots/${bot.id}/messages`, {
  channelId,
  content: '已收到你的工单。',
})
```

后续发消息继续使用同一个 Bot。若要让 Bot 调用空间内应用的命令，参见 [Space App](./space-apps)。
