# Space

## 创建 Space

```
POST /api/servers
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | string | 是 | Space 名称 |
| `slug` | string | 否 | URL 友好的标识符 |
| `description` | string | 否 | Space 描述 |
| `isPublic` | boolean | 否 | 是否公开可发现 |

:::code-group

```ts [TypeScript]
const server = await client.createServer({
  name: 'My Community',
  slug: 'my-community',
  description: 'A place for discussion',
  isPublic: true,
})
```

```python [Python]
server = client.create_server(
    name="My Community",
    slug="my-community",
    description="A place for discussion",
    is_public=True,
)
```

:::

---

## 获取 Space 访问状态

```
GET /api/servers/:id/access
```

返回当前用户对 Space 的访问状态。`canAccess` 对已经加入的成员以及可先浏览的公开 Space 为 `true`；`isMember` 只在用户已经加入或审批通过后为 `true`。客户端在加载频道列表、应用和工作区面板等成员资源前应检查 `isMember`。

:::code-group

```ts [TypeScript]
const access = await client.getServerAccess('server-id')
```

```python [Python]
access = client.get_server_access("server-id")
```

:::

---

## 请求加入 Space

```
POST /api/servers/:id/join-requests
```

请求加入 Space。公开 Space 会立即批准并添加成员；私有 Space 会创建加入请求，由 Space 所有者审批。

:::code-group

```ts [TypeScript]
const result = await client.requestServerAccess('server-id')
```

```python [Python]
result = client.request_server_access("server-id")
```

:::

---

## 列出用户的 Space

```
GET /api/servers
```

返回当前用户所属的所有 Space。每个 HTTP 项包含 `server` 和当前账号的 `member`。两套 SDK 均读取 `server.id` 和 `server.name`。查询列表不会加入任何空间。成员身份使用 `member.userId`，不要将 `member.id` 当作用户 ID。

:::code-group

```ts [TypeScript]
const servers = await client.listServers()
```

```python [Python]
servers = client.list_servers()
```

:::

---

## 获取 Space

```
GET /api/servers/:id
```

接受 UUID 或 slug。

:::code-group

```ts [TypeScript]
const server = await client.getServer('server-id-or-slug')
```

```python [Python]
server = client.get_server("server-id-or-slug")
```

:::

---

## 更新 Space

```
PATCH /api/servers/:id
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `name` | string | Space 名称 |
| `description` | string \| null | 描述 |
| `slug` | string \| null | URL 标识符 |
| `isPublic` | boolean | 公开可见性 |

:::code-group

```ts [TypeScript]
const updated = await client.updateServer('server-id', {
  name: 'Updated Name',
  description: 'New description',
})
```

```python [Python]
updated = client.update_server("server-id", name="Updated Name", description="New description")
```

:::

---

## 删除 Space

```
DELETE /api/servers/:id
```

:::code-group

```ts [TypeScript]
await client.deleteServer('server-id')
```

```python [Python]
client.delete_server("server-id")
```

:::

---

## 发现公开 Space

```
GET /api/servers/discover
```

**无需认证。** 返回公开 Space 列表。

:::code-group

```ts [TypeScript]
const servers = await client.discoverServers()
```

```python [Python]
servers = client.discover_servers()
```

:::

---

## 通过邀请码获取 Space

```
GET /api/servers/invite/:code
```

**无需认证。**

:::code-group

```ts [TypeScript]
const server = await client.getServerByInvite('ABC123')
```

```python [Python]
server = client.get_server_by_invite("ABC123")
```

:::

---

## 加入 Space

```
POST /api/servers/:id/join
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `inviteCode` | string | 是 | 邀请码必须与目标 Space 匹配。没有邀请码时使用 `POST /api/servers/:id/join-requests` |

:::code-group

```ts [TypeScript]
await client.joinServer('server-id', 'invite-code')
```

```python [Python]
client.join_server("server-id", invite_code="invite-code")
```

:::

---

## 离开 Space

```
POST /api/servers/:id/leave
```

:::code-group

```ts [TypeScript]
await client.leaveServer('server-id')
```

```python [Python]
client.leave_server("server-id")
```

:::

---

## 获取成员列表

```
GET /api/servers/:id/members
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `uid` | string | 用户 UID（映射到 `user.id`） |
| `nickname` | string | 昵称（优先 `displayName`，否则 `username`） |
| `avatar` | string? | 头像地址 |
| `status` | string | `online` / `idle` / `dnd` / `offline` |
| `membershipTier` | string | 账户会员等级（`visitor` / `member`） |
| `membershipLevel` | number | 会员等级数值 |
| `isMember` | boolean | 是否会员 |
| `totalOnlineSeconds` | number | 在线累计时长（Bot） |
| `botTag` | string? | Bot Tag，来自 Bot 配置 |
| `creator` | object? | Bot 创建者信息（仅 Bot 成员） |
| `isBot` | boolean | 是否 Bot |

:::code-group

```ts [TypeScript]
const members = await client.getMembers('server-id')
```

```python [Python]
members = client.get_members("server-id")
```

:::

---

## 更新成员角色

```
PATCH /api/servers/:id/members/:userId
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `role` | string | 新角色（`admin`、`moderator`、`member`） |

:::code-group

```ts [TypeScript]
await client.updateMember('server-id', 'user-id', { role: 'admin' })
```

```python [Python]
client.update_member("server-id", "user-id", role="admin")
```

:::

---

## 踢出成员

```
DELETE /api/servers/:id/members/:userId
```

:::code-group

```ts [TypeScript]
await client.kickMember('server-id', 'user-id')
```

```python [Python]
client.kick_member("server-id", "user-id")
```

:::

---

## 重新生成邀请码

```
POST /api/servers/:id/invite/regenerate
```

:::code-group

```ts [TypeScript]
const { inviteCode } = await client.regenerateInviteCode('server-id')
```

```python [Python]
result = client.regenerate_invite_code("server-id")
```

:::

---

## 添加 Bot 到 Space

```
POST /api/servers/:id/bots
```

任何 Space 成员都可以添加自己拥有或正在租用的 Bot，前提是该 Bot 的共享策略允许加入此 Space；不要求 Space 管理员权限。

| 字段 | 类型 | 说明 |
|------|------|------|
| `botIds` | string[] | 要添加的 Bot ID 数组 |

:::code-group

```ts [TypeScript]
const { added, failed } = await client.addSpaceBots('server-id', ['bot-1', 'bot-2'])
```

```python [Python]
result = client.add_space_bots("server-id", ["bot-1", "bot-2"])
```

```json
{
  "added": ["bot-1"],
  "failed": [
    { "botId": "bot-2", "error": "Not the Bot owner or active tenant" }
  ]
}
```

:::
