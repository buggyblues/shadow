# 个人访问令牌

完整服务通过 `POST /api/tokens` 为当前用户会话创建令牌。`GET /api/tokens` 和 `DELETE /api/tokens/:tokenId` 也要求用户会话。仅创建时返回明文。到期或撤销立即失效。每次请求都验证权限，令牌的最近使用时间按分钟合并写入。第一方云端业务入口使用同源账号会话，拒绝混入 Authorization。

`scope` 使用空格或逗号分隔。只读权限和写权限分别授予。令牌同时受当前用户角色、成员关系和资源访问策略约束。

| 资源 | 权限 |
|---|---|
| 基本资料 | 默认 `user:read`。额外授予 `user:email` 可返回邮箱，`membership:read` 可返回会员信息。编辑需要 `user:write` |
| 好友、社区、频道、消息、附件、工作区 | 各使用 `friends`、`servers`、`channels`、`messages`、`attachments`、`workspaces` 后接 `:read` 或 `:write` |
| 商品、购物车、订单、权益 | `commerce:read` 或 `commerce:write`。下单、购买、买家取消、确认收货和租赁签约独立要求 `economy:orders:write` |
| 钱包 | `economy:wallet:read` |
| 充值、资产、打赏、赠送、结算 | `economy:recharge`、`economy:assets`、`economy:tips`、`economy:gifts`、`economy:settlements` 后接 `:read` 或 `:write` |
| Bot | `bots:create`、`bots:manage` |
| 运营接口 | `admin:*` 加当前管理员角色 |

旧令牌曾按任意读写范围通用放行。迁移客户端时按实际业务补充权限。未授权的操作返回 403 和 `INSUFFICIENT_PAT_SCOPE`。`*` 范围也不能管理个人令牌、生成 Bot 令牌或使用密码或会话管理入口。OAuth 授权流程和账号会话各有独立的校验。

服务端根据已注册的路由模板分类。新操作要检查嵌套资源覆盖关系，特别是社区下的商城、工作区和频道，以及消息内的支付操作。行为用例见 [个人令牌集成测试](../../apps/server/__tests__/personal-tokens.integration.test.ts)。

## Bot 凭证

账号站点使用 `/api/v1/business/bots/:id/token`，完整服务使用 `/api/bots/:id/token`。三种操作都需要所有者的有效设备会话。个人令牌、OAuth、租户和 Bot 自身不能管理该凭证。

| 方法 | 结果 |
|---|---|
| GET | 返回 `active`、`issuedAt`、`expiresAt`。未签发或撤销后两个时间为 null |
| POST | 重新签发并且仅这次返回 `token` 和 `expiresAt`，旧凭证立即失效 |
| DELETE | 撤销凭证并断开对应连接。可重复执行，不删除 Bot 和业务记录 |

迁移 `0200` 从可编辑配置清除旧凭证字段。切换后所有者需要重新签发。仅有效签名且凭证摘要、Bot ID、Bot 用户 ID、所有者和有效期均与 `agent_credentials` 一致的令牌可用。更换签名密钥后同样需要重新签发。账号停用会撤销凭证，恢复账号不会复活这些凭证。
