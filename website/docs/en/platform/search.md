# Search

## Search messages

```
GET /api/search/messages
```

Search across messages in Spaces and channels the user has access to.

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `q` | string | Yes | Search text |
| `serverId` | string | No | Limit to a specific Space |
| `channelId` | string | No | Limit to a specific channel |
| `authorId` | string | No | Filter by author user ID |
| `hasAttachment` | boolean | No | Only messages with attachments |
| `limit` | number | No | Max results |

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

Read `messages` and pass `nextOffset` as `offset` for the next page. A null offset ends the list. Search requires 2 to 256 characters. Results exclude archived channels and blocked conversations. Pinned messages use the same pagination.
