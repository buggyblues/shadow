# 搜索

## 搜索消息

```
GET /api/search/messages
```

在用户有权限访问的 Space 和频道中搜索消息。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `q` | string | 是 | 搜索文本 |
| `serverId` | string | 否 | 限定到特定 Space |
| `channelId` | string | 否 | 限定到特定频道 |
| `authorId` | string | 否 | 按作者用户 ID 筛选 |
| `hasAttachment` | boolean | 否 | 仅包含附件的消息 |
| `limit` | number | 否 | 最大结果数 |

:::code-group

```ts [TypeScript]
const results = await client.searchMessages({
  q: 'deployment',
  serverId: 'server-id',
  limit: 20,
})
```

```python [Python]
results = client.search_messages(
    q="deployment",
    server_id="server-id",
    limit=20,
)
```

:::

读取 `messages`，将 `nextOffset` 作为下一页 `offset`。返回 `null` 时结束。搜索词为 2 到 256 个字符，归档频道和已拉黑的私信不参与搜索。置顶列表沿用同样的分页方式。
