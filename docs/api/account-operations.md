# 运营账号与交易审核

## 首次创建运营管理员

完整 API 与账号 API 共用初始化逻辑。仅在没有任何用户的全新实例上，将 `ADMIN_EMAIL` 和 `ADMIN_PASSWORD` 通过服务端的受保护配置注入，账号容器可使用部署目录的 `oauth.env`。使用本人控制的邮箱和随机生成的独立密码，密码长度 12 至 128 个字符，UTF-8 最多 72 字节。用户名可用 `ADMIN_USERNAME` 指定，默认 admin。缺少密码时跳过初始化。空库上提供了密码但配置无效会中止启动。

初始化会与并发注册互斥。完成后使用新账号登录并读取 `GET /api/v1/business/admin/stats`，然后移除初始化配置。未配置时没有通用开发密码。曾使用旧开发默认密码的实例须另行轮换该密码，清理历史会话。

已有用户的库即使传入同一邮箱也不会新增管理员、重置密码或修改角色。升级前由现有管理员核对运营账号及审计，按稳定的 `users.id` 确认身份。若已无管理员，应由获授权的数据库管理员在维护流程中核验身份并记录授权，避免用邮箱推断归属。运营角色 `users.is_admin`、创作平台角色 `account_profiles.role`、会员和项目成员权限分别维护。


租赁争议另见[独立审核与赔付](rentals.md#举报与审核)。所有路径相对于 `/api/v1/business`。使用同源管理员会话。账号变更时在数据库事务内复核操作者、目标账号和最新版本。列表和历史记录使用 `limit` 与 `offset`，默认每页 30 条，最多 100 条。参见[请求与响应字段](account-business.md)。

## 账号

- `GET /admin/accounts` 可传 `q` 查完整用户 UUID 或用户名、显示名的字面子串。可按 `economyStatus` 和 `accountType=user|bot|admin` 筛选。结果只有账号 ID、名称、Bot 与管理员标志、交易状态和时间。姓名只用于检索，写操作只认 UUID。
- `GET /admin/accounts/:userId/economy` 读取账号当前交易状态、最新版本和按时间倒排的变更记录。没有记录时版本为 `initial`。翻页始终返回当前版本。
- `POST /admin/accounts/:userId/economy` 提交上次读取的 `expectedVersion` 和 `expectedStatus`，以及目标 `status`、3 至 300 字符的 `reason` 和幂等键 `idempotencyKey`。同一键重试返回当前状态，变更参数必须更换键。版本过期返回 409，重新读取后由操作者复核。理由会保存到审计记录，勿填写密码、验证码或支付材料。

可设置 `normal`、`economy_restricted` 或 `frozen`。后两项都限制新增消费、续费、充值和卖家结算，保留业务已有的风险分类。该操作不会封禁登录、清空钱包、冻结具体金额或撤销已购授权。余额查询、已发起支付的回调、独立退款与对账仍可执行。已因限制扣款失败的商品订阅解除限制后不会自动追扣。禁止自审、操作其他管理员、Bot 或处于 `banned` 的账号。

## 账号访问控制

`GET /admin/accounts/:userId/access` 返回 `active` 或 `suspended`、`suspendedAt`、`version` 和分页历史。`GET /admin/accounts` 支持 `accessStatus` 筛选。`POST /admin/accounts/:userId/access` 提交 `expectedStatus`、`expectedVersion`、目标 `status`、`reason` 和 `idempotencyKey`。只接受当前管理员的人类设备会话，不能处置本人、其他管理员或 Bot。访问状态过期返回 409。重复请求读取当前结果，历史仅返回操作人账号 ID。

停用时会在同一事务内撤销设备、个人令牌、OAuth 授权与待兑换凭据、密码重置和邮箱证明，作废该主人已签发的 Bot 访问令牌。停用和恢复均保留账号资料、交易流水、会员记录、应用、运行任务和工作区。恢复后需重新登录、授权并轮换所需令牌，原有交易限制继续生效。

`0196` 起停用还会撤销应用会话、访问票据和模型代用令牌。云电脑在下次心跳时断开此前的交互连接，即使账号已经恢复。Webhook 保留配置并标记 `rotation_required`，恢复后依次提交 `rotate` 和 `resume`，使用各次响应中的新版本。定时任务跳过停用期，恢复后至多补一次，保留原有调度周期。

停用期间暂停分配新沙箱、工作站、应用部署和 Bot 执行实例。已有工作区和机器租约保留，排队任务按原策略超时。项目 Bot 必须在首次续租后发送执行事件。停用前已续租的任务可以按原凭据保存结果。`0197` 起原生模型的预留、派发和结算同时检查托管人和请求人。派发后失去授权的用量保留为待核对，防止重复付费调用。

完整服务与账号 API 均使用 `POST /api/v1/business/admin/accounts/:userId/access` 停用或恢复账号。停用保留原业务记录。迁移 `0193` 不根据历史昵称推断账号状态。

## 权益审核

1. 买家或有权限的店铺管理者登录后提交 `POST /entitlements/:entitlementId/refund-requests`，填写 `reason`，可附 `evidence`。买家只能为自己独立支付的单项权益申请。待审权益暂停使用，重复申请返回 409。买家及原提交人用同路径 `GET` 分页查看进度与退款额。其他人得到空列表。买家提出的退款如获批准，退款额必须大于零。
2. 管理员调用 `GET /admin/commerce/reviews`。默认 `status=pending`，最早提交的在前。传 `status=closed` 查看已审记录，也可按 `shopId` 或买家 `userId` 筛选。续费权益显示最近一期订单，收款人来自下单时的结算行。
3. 只有详情 `GET /admin/commerce/reviews/:requestId` 包含举证材料和审核备注。举证内容由申请人提交，按不可信数据处理。
4. `POST /entitlement-review/:requestId/decision` 提交 `approved`、可选 `note` 与 `refundAmount`。审批人不能是买家、提交人或该订单的收款人。拒绝时恢复原权益状态。批准时撤销权益，退款受原付款、单项权益和可退金额约束。并发重复审批返回 409。

钱包原路退款、会员退订、实物订单售后和外部支付退款各有不同的账本依据。见[购买与履约](merchant.md)、[会员](subscriptions.md)和[外部支付](payment-operations.md)。[接口联测](../../apps/server/__tests__/account-operations.integration.test.ts)覆盖权限、并发修改、审计失败回滚、旧键重试、受限账号退款和团队店铺审核。

## 管理后台的列表与消息

完整服务的管理员使用 `/api/admin` 下的 `users`、`bots`、`servers`、`servers/:id/channels`、`invite-codes`、`password-logs`、`space-apps` 和 `space-app-catalog`。八个列表统一返回 `{ items, total, limit, offset, nextOffset }`。`limit` 为 1 至 200，默认 50，两个应用列表默认 100。`offset` 从 0 开始，下一页使用 `nextOffset`，为 `null` 时结束。密码日志的 `userId` 过滤同时作用于明细和总数。

`/api/admin/users` 是包含联系邮箱的受限资料目录。交易审核使用 `/api/v1/business/admin/accounts` 的精简账号字段，保留独立的隐私边界。两处都使用同一个用户 ID。停用账号走账号访问命令。钱包调整须使用[带理由和幂等键的调账接口](payment-operations.md)。

`GET /api/admin/servers/:serverId/channels/:channelId/messages` 按空间和频道共同限制范围，排除私信、项目频道和已停用的私人收件箱。读取更早消息时，将 `nextCursor` 原样编码为 `cursor`，保留微秒和同一时间的消息 ID。末页返回 `nextCursor: null`。
