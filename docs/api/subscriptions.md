# 会员订阅和积分

接口字段与客户端方法见[第一方服务契约](account-business.md)。第一方请求以 `/api/v1/business` 开头，完整 REST 接口使用 `/api`。会员购买、积分、退款、续费授权需要用户会话。管理员操作还要验证当前管理员角色。

## 方案与计价

1. 运行迁移 `0171_membership_billing`。新环境没有默认方案，也不自动收取费用。
2. 管理员向 `POST /admin/membership/plans` 提交唯一的 code、方案名、1 至 366 天的 periodDays、整数虾币 priceCoins 和 idempotencyKey。可另设兑换价 pricePoints、每个完整钱包付费期结束时发放的 rewardPoints。系统不提供积分提现和直接兑换余额。
3. 用户读取 `GET /membership/plans` 的在售方案。向 `POST /membership/subscriptions` 提交 planId、支付单位 method（wallet 或 points）、该单位的 expectedAmount、idempotencyKey。autoRenew 默认关闭。积分只能单次兑换。
4. 通过 `GET /membership/me` 查询当前能力，通过 `GET /membership/subscriptions` 查询账期、当期授权和方案。服务端在读取时判断时效。会员资格独立于商品权益、项目成员和计算配额。管理员和已兑换邀请码的长期会员无需付费，付费期间兑换邀请码会关闭续费。
5. 向 `PUT /membership/subscriptions/:subscriptionId/renewal` 提交 autoRenew、idempotencyKey。开启需要再次确认 expectedAmount。关闭保留当期权益，即使账号已限制经济操作也可停止续费。

方案的经济条款发布后固定。改价时使用新 code 发布，向旧方案的 `POST /admin/membership/plans/:planId/retire` 提交 reason 永久停卖，立即关闭该方案全部续费。历史账期保留原始金额和支付方式。

## 到期、积分与退款

按 UTC 的连续 24 小时计一天，当前期结束时即失效。调度器每分钟处理一次到期记录。自动续费需要仍在售的同价方案、明确授权、正常账号状态和足额钱包余额。余额不足时关闭本期，不产生部分扣款或隐含欠款。任务延迟不足一天时从实际续费时间开启完整新一期。延迟满一天后终止续费，用户可重新购买。

积分账本 `GET /rewards/points` 返回余额与按时间倒序的流水。完整使用的钱包付费期在结期时发奖励，已退款的账期和积分兑换期不发放。管理员可用 `GET /admin/points?userId=...` 查询，向 `POST /admin/points/adjustments` 提交 userId、非零整数 delta、reason 和 idempotencyKey 做有审计的调整。不能给本人调整或使余额为负。

管理员使用 `GET /admin/membership/subscriptions?userId=...` 查账，向 `POST /admin/membership/subscriptions/:subscriptionId/refund` 提交当前 periodId、reason 和 idempotencyKey。仅可将未结束的当期全额退回原钱包或积分账户，同时终止该订阅。购买商品、外部充值和会员分别处理退款。

同一业务操作重试须使用同一幂等键和相同入参。重试读取最新状态，不重放已经撤回的授权。金额不一致、旧账期或键冲突返回 409。余额不足返回 402。管理员调整、续费授权和退款均写入经济审计。

## 部署

完整服务默认运行所有定时任务。独立账号服务默认运行商业任务及自己的维护任务，保留计算和租赁调度边界。共用数据库时指定一个调度责任方。选择独立 scheduler 进程时，在 API 和账号服务中设置 `SHADOW_SCHEDULER=external`。数据库行锁和每期流水保证多个实例交接时不会重复扣费。监控订阅调度的失败计数和账期过期时间。

## 邀请会员和注册奖励

`/api/v1/business/invite-codes` 是会员邀请码。当前会员可一次创建 1 到 5 个码，按页查看自己发出的码，停用或删除自己尚未核销的码。发码人和管理员都不能删除已核销的长期会员凭据。加入社区空间使用独立的 `/servers` 邀请，项目和好友关系各自授权。

`POST /api/auth/register` 和 `POST /api/auth/sign-up/email` 均使用 `inviteCode`。不再接受 `referralCode`。新账号、公开资料、个人空间和邀请码核销在同一事务内完成。邮箱验证码和第三方首次登录也走同一条开通流程。

默认关闭自动注册赠币。活动期间在所有账号和完整 API 实例统一设置 `SHADOW_SIGNUP_REWARDS=1`。每个新账号仅发一次 1,000 虾币欢迎奖励，注册时使用有效邀请码时双方各额外获得 500 虾币。奖励、流水与注册一起提交或回滚。关闭活动不会冲销历史余额，不展示邀请奖励任务，邀请码仍可授予会员。重新登录、切换客户端、`POST /membership/redeem-invite` 和资料补全都不产生注册奖励。

任务中心 `GET /tasks` 按实际领取和入账状态返回任务。`POST /tasks/:taskKey/claim` 将领取记录、奖励明细和钱包流水一次提交。重复领取返回 409，历史未入账领取可按原始金额重试。`GET /tasks/rewards` 记录逐笔虾币奖励，`GET /tasks/referral-summary` 统计已入账的邀请奖励。会员积分单独记在 `/rewards/points`。
