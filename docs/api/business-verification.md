# 第一方业务 API 验收

[业务契约](account-business.md)列出部署到账号服务的业务操作。完整服务按各操作允许的会话、个人令牌或 OAuth 权限鉴权。第一方会话只访问契约公开的操作。项目消息、通知中心、账号登录和支付回调各有独立的入口与验证规则。

## 商品图片与目录

商品目录按店铺和可见状态汇总分类，再按分类筛选、分页。草稿只对管理者可见。展示图使用独立上传入口，验证实际格式，旋转、缩放并移除元数据后存为 WebP。图片和交付文件共用配额，列表按用途隔离。商品引用时检查店铺、用途和对象是否仍存在。下架后，若该图片已没有其他在售商品使用，买家的原链接立即失效。测试覆盖伪造格式、重复上传、交付文件冒充图片、跨店引用、私有草稿预览和引用中的删除保护。

## 交易验收

[商城](merchant.md)的直购、购物车和聊天卡片都检查确认金额和幂等键。验收包含同一张卡片并发购买、错价和篡改规格、陌生人和已拉黑关系、交易取消后重放、库存及买卖双方流水。永久付费权益走独立审核，买家可查询 `refundRequests`，结果不含举证文件和内部审核意见。

## Space 与频道

第一方 SDK 的 Space 操作使用 `/api/v1/business/servers`，沿用服务内的 `servers.id`。`spaceInvite` 预览邀请码，`joinSpace` 同时校验空间与邀请码。公开发现、申请预览与普通成员列表不会返回邀请码。创建者可在创建响应中获取邀请码，管理员可轮换。查询空间列表只返回已有成员关系。退出和移除后都要重新获准加入，频道数只计算当前成员有权查看的活跃频道。

两种部署添加好友都使用 `{userId}`，可先通过公开资料查找 UUID。申请和通过时都要检查双方账号可用。

`requestSpaceAccess` 和 `requestChannelAccess` 都返回 `status`。公开资源成功时为 `approved`，私有资源待审批时为 `pending` 并带 `requestId`。管理者从 `/api/v1/notification-center` 的目标对象取出申请 ID，通过 `reviewSpaceAccess` 或 `reviewChannelAccess` 处理。第一方操作统一返回 HTTP 200，完整服务保留原有 200、201、202 响应。审批准入与写入成员关系同时提交。退出或被移除会清理归档频道和待审批记录，再次加入不会恢复旧私有频道权限。读取公开频道不会自动订阅。`isMember` 表示已加入频道，管理权限单独由 `canManage` 表示。

升级时，迁移 `0185` 将同一空间、同一用户的重复记录合并。冲突时以 `servers.owner_id` 为准，并保留较低权限的普通成员记录。被调整的原始记录保存在 `space_membership_history`，随对应空间或用户删除。

## Bot 身份与投放

用户在 `listBots` 查看自己创建或授权应用创建的 Bot。`createBot`、`getBot`、`updateBot` 和 `deleteBot` 使用 Bot ID，`userId` 是聊天作者的 `users.id`。所有者用设备会话管理[凭证](personal-access.md#bot-凭证)，用 `enabled` 控制启用状态。心跳与用量上报由完整服务管理。

私有 Bot 的主人先用 `updateBot` 将 Space ID 加入 `allowedServerIds`，再用 `addSpaceBots` 入驻，按 `added` 和 `failed` 逐个检查。`addChannelMember` 使用 Bot 用户 ID。公开频道也须显式加入。普通邀请码和加入申请不能代替安装。收回 Space 访问权会在同一事务清理该空间的频道成员及待审申请，其他空间、运行任务和工作区保持不变。OAuth 代发还要求应用与授权人同时匹配该 Bot，并校验授权人和作者各自的频道权限。

[Bot 策略](bot-access-policy.md#policy)覆盖空间默认值、频道继承、租约过期、语音管理权限和批量更新回滚。`getBotChatAccess` 与私信发送共用访问检查。

迁移 `0190` 保留历史消息作者，以 `agents.user_id` 为后续写入身份。旧双身份仅在应用、主人和 Bot 均可验证时合并普通成员权限，并记录原授权。恢复范围限于仍允许加入的空间和其中活跃的普通公开频道。私有房间、客服、项目、私信和管理员角色均不会被转授。归属冲突时关闭代发。

## 实时消息

完整服务在实际广播前分批校验 Socket.IO 连接的会话、频道权限和私信屏蔽关系，线程和语音房间继承所属频道的检查。第一方会话使用相同的判定规则，仅接收变更提示，再通过 HTTP 拉取内容。HTTP 与 WebSocket 共享消息提交、提及和线程广播逻辑。客户端重连后重新订阅，Bot 只重放当前允许访问的频道。

## 商城客服

`openSupportTicket` 为指定 Space 中的客户建立独立私有频道，并校验商品归属。相同客户的后续咨询沿用同一频道，归档后再次咨询会恢复该频道。创建时显式加入客户、店主和已获准加入本空间的客服 Bot。其他管理员按当前职务访问。普通频道的邀请、加入审批和公开设置不能变更客服频道。只有管理员可以用 `setSupportBot` 指定客服，传入 `botUserId: null` 解除指派，原客服对旧工单的显式访问权同步撤销。

升级时，迁移 `0186` 根据旧频道名和实际工单作者核对客户。没有唯一归属的历史频道、同一客户的重复旧频道改为私有归档，保留消息供管理者核对。新会话以完整用户 ID 和 Space ID 唯一标识。

## 运行

在仓库根目录安装锁文件指定的依赖及 Python SDK 的依赖。测试会创建账号、订单、账本记录和临时私有对象。使用独立的测试库、对象存储桶及临时密钥。不要使用生产账号、密钥或数据。测试使用回环 HTTP 和 SMTP 接收器，并在本地验签支付事件。它们不会验证支付机构的真实入账或邮件到达率。

1. 设置 `NODE_ENV=test`、`DATABASE_URL` 和临时生成的 `JWT_SECRET`。为测试数据库执行 `pnpm --filter @shadowob/server db:migrate`。
2. 配置测试实例的 `MINIO_ENDPOINT`、`MINIO_PORT`、`MINIO_ACCESS_KEY`、`MINIO_SECRET_KEY` 和 `MINIO_BUCKET`，设置 `SHADOW_TEST_OBJECT_STORE=1`。测试还会创建并移除随机命名的私有附件桶。下载测试比较原始字节，检查同长度损坏对象、跨频道请求和撤权后的访问。
3. 可将 `REDIS_URL` 指向专用 Redis 以验证共享计数和语音状态。留空时使用进程内状态，并跳过多实例语音并发测试。已配置 Redis 且限流计数不可用时，受限请求会收到 503 和 Retry-After，写入不会执行。测试期间保留本地回环监听权限。
4. 执行 `pnpm check:cloud` 和 `pnpm test:business`。后者构建 TypeScript SDK，并通过本地 HTTP 服务调用 TypeScript 和 Python 客户端。命令按业务契约枚举成功响应，缺少操作、状态码错误、字段不匹配或任一测试失败都会使命令失败。

## 覆盖范围

- 路由装配核对原有接口顺序和新增操作。[网关检查](../../apps/cloud/testing/ownership.test.mjs)对照账号契约，分别核对两份 Caddy 配置的转发顺序。[部署包验收](../../apps/cloud/testing/README.md#账号服务部署包)验证编译后的 API、独立调度器、跨入口撤权、迁移保护和退出。逐项检查匿名、混合凭据、跨源请求、非法路径标识符和后台角色。另测请求体大小、分页和不同账号的限流隔离。
- [好友申请、撤回与双向联系限制](contacts.md)、会话通知、私信、社区频道、话题、表情、语音凭据和项目资源授权分别验证。语音测试在本地生成短期凭据，不接入公网音视频。
- [账号与交易审核](account-operations.md)、[交易与履约](merchant.md)、[会员和积分](subscriptions.md)、[支付与对账](payment-operations.md)、[邮箱和回执](mail-and-recovery.md)、[打赏和赠送](community-transfers.md)覆盖幂等、权限、并发、失败恢复或退款等适用场景。
- 在[默认报价迁移](../../apps/server/__tests__/catalog-publication.integration.test.ts)和[空间文件](../../apps/server/__tests__/workspace-authority.integration.test.ts)用例中检查重复报价隔离、显式重新发布、文件来源、频道撤权及存量工作区合并。
- [Bot 租赁](rentals.md)覆盖签约前变价、押金与首日扣费、消息预留和结算、Bot 自报用量、租客确认、提前终止和独立审核。
- 覆盖数字统计每个操作至少一次通过递归字段检查的成功响应。SDK 还需独立运行契约回归。该数字不包含所有参数组合、完整服务专用 API、部署网关和外部供应商联调。

## 字段边界

第一方入口按契约递归检查请求字段，未声明的查询或 JSON 请求体参数分别返回 400 `INVALID_QUERY_FIELDS` 或 `INVALID_REQUEST_FIELDS`。[附件上传](conversation-events.md#私有附件)由独立的限长多段解析器检查字段，拒绝重复或未知部分。各领域继续校验取值、身份和资源权限。成功响应只传递对应模型声明的字段，数据库增加列不会自动发布。消息卡片、商品配置和举证等已声明的扩展字段应视作不可信数据。下载操作直接返回授权后的文件流。

## 失败响应与重试

业务入口的 JSON 错误均提供稳定的 `code`。按 HTTP 状态码和 `code` 处理，不解析错误文案。完整服务专用入口按对应模块的响应结构处理，部署前核对[升级手册](../architecture/service-rollout.md)。跨源会话请求会在路由前返回 403 `UNTRUSTED_ORIGIN`。OpenAPI 的 `AccountBusinessError` 与各状态的响应组件可用于生成客户端。

- 400、413 和 415 分别检查参数、请求大小和内容类型。分页参数限单值，`limit` 取 1 到 100，`offset` 取 0 到 99999999。具体业务可以进一步缩小范围。
- 401 需要重新验证账号。403 检查会话来源及当前权限。404 也可表示资源对当前主体不可见。
- 409 先读取当前订单、账号状态或版本。相同请求重试沿用原幂等键，已修改的请求单独确认。幂等冲突不能通过自动换键解决。
- 429 或 503 可能附带秒数形式的 `Retry-After` 响应头。账号 SDK 分别通过 `retryAfterSeconds` 与 `retry_after_seconds` 提供等待时间。SDK 不会自动重发交易。外部支付超时应先[查询支付单和对账](payment-operations.md)。

## 增加业务操作

维护 `packages/contracts/account-business.v1.json` 及对应领域处理器，运行 `pnpm generate:business`。通过 `businessFixture` 发送带第一方会话的请求，或在 SDK 的回环测试中检查真实响应。新的测试文件加入 `scripts/test-business.mjs` 的套件清单。发布制品前重新运行两项检查，并按发行约定固定版本和摘要。

### Private downloads in personal shops

Use the shop manager session to send a multipart upload to `POST /shops/{shopId}/files` under the business API. The `message` part contains a fresh `idempotencyKey`. The `file` part is a single nonempty file up to 64 MiB. Keep that key for retries of the same upload. Storage is private and counts against the uploader's quota. Only the public cover belongs in product media.

Set the product type to `entitlement`, with `resourceType` set to `shop_file`, `resourceId` set to the returned ID and `capability` set to `download`. Publish the shop and set `globalPublic` on the active product for discovery. Test with a second account and the price from checkout preview. The buyer downloads via `GET /entitlements/{entitlementId}/download`. Changing the product to a new upload keeps older purchases on the original file. Revoked and expired purchases cannot download. Unreferenced files may be deleted by the uploader via `DELETE /shops/{shopId}/files/{fileId}`.

### File editions

For a single `shop_file` grant, use `entitlementConfig.skuFiles` to override the download for selected variants. Each entry supplies a unique `skuCode` matching one active SKU, the `resourceId` of a complete delivery upload from this store and an optional `privilegeDescription`. Other variants use the default file. An override is not an additional entitlement. A non-repeatable product still permits one active purchase.

Preview with the selected `skuId`, then send that SKU, `expectedAmount` and the quoted `entitlement.resourceId` as `expectedFileId` when purchasing. A changed file returns HTTP 409 before a debit, even at the same price. Refresh and confirm the new terms. Direct, offer, message-card and basket checkouts resolve the SKU on the server. Completed orders retain the exact file they purchased.
