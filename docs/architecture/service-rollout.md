# Ninoid 云端服务的升级与验收

虾豆负责 Ninoid 的云端业务。完整 API 与账号 API 共享业务模块、用户 ID 和交易记录。网关只暴露当前部署授权的入口。服务分工见[架构决定](../decisions/infrastructure-and-creative-runtime.md)，路由和请求字段见[第一方服务契约](../api/account-business.md)。

## 从哪里核对实现

| 领域 | 实现与检查 | 可观察结果 |
| --- | --- | --- |
| 装配、路由与契约 | [启动与装配](../../apps/server/src/bootstrap/)、[进程入口](../../apps/server/src/entrypoints/)、[路由声明](../../apps/server/src/bootstrap/routes.ts)、[契约源](../../packages/contracts/account-business.v1.json) | 两个 API 复用领域注册。第一方业务、签名回调、完整服务和 Worker 的入口分开。独立调度器和内置模式共用任务实现 |
| 身份和权限 | [账号与凭据](../../apps/server/src/modules/identity/)、[访问策略](../../apps/server/src/security/access.service.ts)、[首位管理员](../api/account-operations.md) | 主体取自经验证的 `users.id`。会话、个人令牌、OAuth、Bot 和设备保持各自范围。撤权后再读、再写和实时连接都重新校验 |
| 社交和消息 | [关系控制](../api/contacts.md)、[消息和附件](../api/conversation-events.md)、[项目频道](../api/project-channels.md)、[通知](../api/notification-center.md) | 从创作者 UUID 申请好友，收件人接受后发送私信和作品链接。另行授权项目成员后才能进入项目群聊。撤权后拒绝读写。拉黑保留历史且阻止继续联系 |
| 交易和运营 | [店铺和履约](../api/merchant.md)、[会员和积分](../api/subscriptions.md)、[充值和退款](../api/payment-operations.md)、[邮箱和回执](../api/mail-and-recovery.md)、[转赠](../api/community-transfers.md)、[租赁](../api/rentals.md) | 核对幂等回放、并发余额、库存、交付、使用权、退款冲回和操作员审计。完成支付后仍需按购买人、发行店铺和资源核验使用权 |
| 云创作与媒体 | [账号资料](../../apps/server/src/modules/identity/services/platform-account.service.ts)、[创作服务交接](../decisions/infrastructure-and-creative-runtime.md) | 创作进程维护项目、协作、作品和媒体。账号进程通过授权投影核对当前成员和个人媒体归属。平台写入方与 SDK 消费方可独立构建 |
| 资源生命周期 | [资源目录](../../apps/server/src/modules/compute/resource-catalog.ts)、[生命周期测试](../../apps/server/__tests__/resource-directory.integration.test.ts) | Machine、Computer、Workspace、Runtime、Bot、Application、Job、Lease 各有独立标识和状态。目录不授予执行权。电脑关闭后持久工作区仍可恢复，关闭 Studio 不停止独立云任务。Rust 计算实验保留原切换边界 |

## 切换顺序

1. **备份并核对现有状态。** 在可恢复的副本上升级。记录用户、有效设备会话、好友、消息、订单、钱包余额和冻结额、在途支付、交付、有效权益与租赁合同。保留原对象存储、账号密钥和会话 Cookie 名称。命令行和服务启动共用[数据库迁移入口](../../apps/server/src/bootstrap/database.ts)，依次执行 SQL 和启动校验。如库中已有 `users` 但没有 Drizzle 迁移历史，启动会报 `DATABASE_HISTORY_REQUIRED`。原先仅由结构同步创建的开发库应先备份，另建空库执行完整 SQL 迁移，再按实际差异校验和迁移数据。不要伪造迁移记录。
2. **准备创作服务的只读接口。** 全新部署先建立账号数据库和迁移，再运行 Ninoid 创作迁移。已有部署在切换账号流量前，在同一库和 schema 检查 `studio_service_access_v1`、`application_avatar_ownership_v1` 和 `application_paired_computers_v1`。后两者分别由 Ninoid 的社区媒体、项目设备仓库创建。前者决定项目授权。缺少归属记录时不能设置对应头像，未获得授权的电脑不进入个人目录。不能直接读取底表补齐权限。
3. **排空旧写入并升级数据库。** 停止旧的交易调度和写入进程，保留工作区和 Bot 执行任务。只用一个迁移执行器运行 `pnpm --filter @shadowob/server db:migrate`。按[存量数据复核](#存量数据复核)检查头像、租赁和报价。升级前检查下方的邮箱唯一性和活动开关。0200 清除配置中的旧 Bot 凭证，需由[所有者重新签发](../api/personal-access.md#bot-凭证)。升级后核对 [Space 文件](../api/space-files.md)的恢复目录、上传记录和付费文件读取。应用授权迁移 0198 后，旧启动凭据、命令令牌和历史批准需要重新签发或确认。见[Space 应用委托](../api/space-app-delegation.md)。0196 和 0197 扩展[账号停用范围](../api/account-operations.md#账号访问控制)，启用前同步升级计算与调度进程。0195 增加订单核账索引。先查[旧订单和结算异常](../api/merchant.md#旧订单与账目异常)，处理没有结算凭据的历史在途订单。0194 发布 `platform_project_guests_v1` 后，运行或重启配套创作服务，核对 `application_project_targets_v1` 和 `studio_service_access_v1`。旧创作服务仍可启动，邀请能力在投影准备好后开放。核对 [运行时所需字段](../../apps/server/src/db/schema-invariants.ts) 及已启用的触发器后再启用相应版本的账号 API、完整 API 和调度器。不要让旧计费进程与使用新预留和确认规则的进程并行扣款。
4. **确认调度归属。** 单个账号 API 可使用默认内置业务调度。完整服务的内置调度还包括计算任务清理和已配置的项目触发器。同时部署两套 API 或多副本时，可统一设置 `SHADOW_SCHEDULER=external`，并启动一套 `pnpm --filter @shadowob/server cloud:scheduler`。使用账号制品时从运行目录启动 `node entrypoints/scheduler.js`，完整服务镜像中使用 `node apps/server/dist/entrypoints/scheduler.js`。沙盒 Worker 入口单独打包为 `apps/server/dist/entrypoints/worker.js`，只在已授权的执行节点运行。保持数据库、存储、密钥与发信配置一致。确认日志出现 `Ninoid scheduler ready`，再核对到期账期、待交付任务、邮件和租金实际向前推进。外部模式没有内置业务调度兜底。
5. **配置服务并做切换前验收。** 核对[部署手册](../../apps/cloud/deployment.md)中的域名、私有桶和同源 Cookie。账号站点使用 `/api/v1/business` 和独立项目、通知入口。支付签名回调只映射 `/api/v1/webhooks/stripe`，不发布到客户端方法。多进程共享限流和语音状态时配置独立 Redis。检查 `/health`、`/api/v1/session`、登录与退出、用户和运营访问、撤权、重连、附件读写及回调去重。
6. **同步切换 SDK 与服务。** 核对客户端与当前[业务契约](../api/account-business.md)后，构建共享包和 TypeScript SDK 后运行 `node packages/sdk/browser-release.mjs <新目录>`。逐项比对[对应版本的固定清单](../../packages/sdk/browser-releases/)，核准 `release.json` 的 SHA-256 后，在 Ninoid 执行 `node tools/development/import-cloud-sdk.mjs <目录> <核准摘要>`。保留已固定版本。变更代码或声明需要新的发行版本。两个仓库都不依赖对方的本地源码目录。先在隔离部署完成联合验收，再给匹配的客户端开放流量。

## 云电脑 SDK 切换

将 TypeScript、Python 和 Ninoid 浏览器 SDK 一起升级到 4.1.0。该版本支持买家按 `shopId` 筛选本人的订单，通过 `nextOffset` 继续读取充值记录，以及显式清空租赁时段或解绑已下架的 Bot。收款结果只按当前账号的服务端回执确认。

4.0.0 起，云端资源列表统一使用分页对象。旧客户端会把资源列表首屏当作数组读取，必须和服务同步切换。核对[电脑](../api/cloud-control.md)、[工作区](../api/sandbox-jobs.md)、[托管与版本](../api/harness-hostings.md)的首屏、末页和跨页读取。列表默认每页 30 项，末页固定返回 `next: null`。交互请求使用按页方法，确需全量时使用 SDK 的自动翻页方法。

## 云电脑与账号库合并升级

使用 `pnpm --filter @shadowob/server db:migrate` 或对应版本的服务启动入口。升级前停止旧版本写入，保留数据库和开发盘备份。命令行与服务使用同一把数据库锁。

- 全新库和统一服务库按迁移清单升级。
- 从云电脑分支升级时，共同历史截止 `0170_computer_apps`。原分支独立发布的 `0171_computer_drives`、`0172_drive_plans`、`0173_native_harnesses` 分别对应统一清单的 `0187`、`0191`、`0209`。可从其中任意一步升级。[合并逻辑](../../apps/server/src/db/compute-upgrade.ts)核对顺序、时间和 SQL 摘要，在一个事务里保留已执行的变更，补齐账号、交易和其余迁移并检查约束。已有开发盘和配额不重新初始化。
- 出现 `COMPUTE_HISTORY_CONFLICT` 时停止切换，使用备份核对原发行版和迁移清单。直接运行通用迁移工具可能因分支时间戳更晚而跳过缺失的迁移。不要手动写迁移记录。
- 升级后检查开发盘配额、原生 Bot 托管目标、设备会话、订单、余额和有效授权。按[部署包验收](../../apps/cloud/testing/README.md#账号服务部署包)在隔离库验证错误历史拒绝、升级回滚和重启。

## 升级后的业务行为

- 用独立测试账号执行[联合验收](../../apps/cloud/testing/README.md#账号与创作服务联合验收)，核对同一设备、好友申请、邀请、项目只读、消息、附件和撤权。初次认证不按邮箱自动关联身份。核对历史设备到期时间、OAuth 授权、Bot 账号与私有频道，检查重复成员与不可确认的客服归属。
- 保留长期会员和邀请兑换记录。新环境需由运营发布会员方案。积分兑换仅单次使用。钱包自动续费依赖本人明确同意和金额确认。缺少授权的历史订阅到期停止，不能根据历史购买推断续费意愿。
- 发信和支付分别启用。旧缓存验证码和密码重置链接需要重新申请。历史邮箱不自动验证，交易回执需用户开启。SMTP 发送后进程中断可能导致同一邮件重投，邮件状态不会触发第二次记账。
- 新增充值使用美元分。原路退款须另外启用 `STRIPE_OPERATOR_REFUNDS=1`。按支付单核对成功、部分退款、争议、冻结和待追回金额。已通过供应商受理但没有本地结果的请求先查单对账，不能换键重复发起。
- 新的自动交付只重试已建立任务的订单。存量订单不批量重放。历史租赁用量保留原始记录，待确认 Token 用量只有租客明确确认才进入新扣款。首次升级另行复核历史风险记录、无归属的拉黑记录和已撤销权限。

## 存量数据复核

Bot 的资源 `id` 用来管理配置和凭证，`userId` 用来加入空间与发送消息，`ownerId` 标识所有者。OAuth 创建只返回 `{ id, userId }`，代发还要求应用、授权人和频道访问均有效。删除应用会解除其代发绑定，保留 Bot 和原作者。

升级 `0205` 前检查 `SELECT user_id FROM agents GROUP BY user_id HAVING count(*) > 1`。有结果时先核对归属，迁移会以 `AMBIGUOUS_BOT_ACCOUNT` 停止。升级后核查 `bot_origin_exceptions` 与 `buddy_identity_history` 中未确认的记录。旧发信主体、所有者或应用不一致的绑定不能代发，不会转移成员权限或历史消息。新代码只从 `agents` 读取 Bot 归属和应用绑定。

- **Bot 契约**由 [0207](../../apps/server/src/db/migrations/0207_bot_contract.sql) 迁移配置、好友与租赁引用、店铺客服设置、默认输入目标和授权范围。原有明确的授权按同等权限迁移。切换期间停止旧写入，更新调用方和服务后重新打开 Space App，重新签发已失效的启动凭证。Bot 身份与历史消息保持不变。
- **商品评价**由 [0208](../../apps/server/src/db/migrations/0208_review_privacy.sql) 将历史匿名标记移到 `reviews.is_anonymous`。上线前核对匿名评价数量，确认买家订单中能查到原文，公开页和商家回复不会返回评价者账号 ID 或订单 ID。
- **Bot 策略**由 [0206](../../apps/server/src/db/migrations/0206_bot_policy.sql) 分离语音与文字配置。保留已存的回复规则，新增的频道配置逐项继承空间默认值。按[策略契约](../api/bot-access-policy.md)核对生效值与语音权限。
- **头像**由 [0202](../../apps/server/src/db/migrations/0202_space_avatar_ids.sql) 仅转换原公开快照与所有者都匹配的 Space 图标。其他记录由有权用户重新上传，不公开原始对象。
- **租赁**由 [0203](../../apps/server/src/db/migrations/0203_rental_catalog.sql) 把退役价格保存在 `agent_listing_retired_prices`。按旧价发布、隐藏或已解绑的在售条目暂停，出租方核对后再上架。已签合同沿用原计价快照。
- **商城**由 [0204](../../apps/server/src/db/migrations/0204_catalog_publication.sql) 隔离同一商品的多个默认报价，记录 `retiredDefaultOffer`。商家确认价格和收款方后显式发布。无法核对扣款凭据的历史订单进入[订单复核](../api/merchant.md#旧订单与账目异常)，不能自动补扣或重发。

## 复验与回退

- `pnpm check:all` 检查模块、迁移、SDK、导出和工作区规则。按[接口验收](../api/business-verification.md)运行 `pnpm test:business`。使用独立测试库和回环对象存储执行 `pnpm --filter @shadowob/server exec vitest run --maxWorkers=1 --testTimeout=30000`。另行执行[账号部署包启动测试](../../apps/cloud/testing/README.md#账号服务部署包)和两个 SDK 的回归。
- 本地回环测试覆盖数据库、共享计数、HTTP、实时消息、SMTP 和私有对象。签名测试事件和模拟支付渠道不验证真实资金到账。上线前在实际部署环境另验网关与证书、支付渠道测试账户、发信域名、音视频和目标计算节点。
- 出现重复扣费、账本差异、权限扩大或任务积压时，先暂停受影响入口和调度。保留订单号、业务幂等键、支付事件 ID、账本和审计。排空并核对未决任务后，切换到兼容当前数据的版本。保留新增表和投影，禁止恢复旧快照覆盖新交易或恢复已撤销权限。

## 账号目录切换

在受控环境检查 `SELECT count(*) FROM (SELECT lower(btrim(email)) FROM users WHERE NOT is_bot GROUP BY 1 HAVING count(*) > 1) conflicts`。非零时先让运营核对归属并分开重复的登录地址，迁移 `0201` 遇到歧义会中止，启动日志报告 `AMBIGUOUS_ACCOUNT_EMAIL`。修正冲突后用同一批迁移重新启动，操作步骤可在隔离库执行[存量升级演练](../../apps/cloud/testing/account-upgrade.mjs)。不会按邮箱合并账号或变动资产。为现有真人用户补资料时保留已占用的公开名和创作者角色，同名用户获得独立的随机公开名。新用户通过数据库触发器初始化，Bot 不进入创作者目录。

上线前统一所有 API 实例的 `SHADOW_SIGNUP_REWARDS`，默认关闭。开启会产生可消费的余额，金额见[注册奖励](../api/subscriptions.md#邀请会员和注册奖励)。重放登录和资料迁移不补发历史奖励。账号停用和平台管理员角色与创作者角色分别处理。
