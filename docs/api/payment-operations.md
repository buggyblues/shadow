# 充值、退款与钱包对账

[业务契约](account-business.md)定义请求和返回值。下表路径均相对 `/api/v1/business`。账户入口只接受同源登录会话。运营写入重新检查操作者权限，禁止给自己调账或处理自己的退款。所有金额均为整数。

| 用途 | 方法和路径 |
| --- | --- |
| 可用状态、档位、限额 | `GET /recharge/config` |
| 创建充值 | `POST /recharge/create-intent` |
| 支付后主动确认 | `POST /recharge/confirm` |
| 本人记录与明细 | `GET /recharge/history`、`GET /recharge/orders/:orderId` |
| 运营查询 | `GET /admin/recharge/orders`、`GET /admin/recharge/orders/:orderId` |
| 复核支付方记录并处理待追回余额 | `POST /admin/recharge/orders/:orderId/reconcile` |
| 发起原路退款 | `POST /admin/recharge/orders/:orderId/refund` |
| 对账和调账 | `GET /admin/wallet/audit?userId=…`、`POST /admin/wallet/adjustments` |

## 服务运行条件

先应用迁移 0174 和 0175。完整 API 进程读取环境变量。独立账号容器从部署目录受保护的 `oauth.env` 加载配置。不要把密钥写入仓库、SDK、浏览器或日志。

- 同一支付环境配套设置 `STRIPE_SECRET_KEY`、`STRIPE_PUBLISHABLE_KEY`、`STRIPE_WEBHOOK_SECRET`。缺项时关闭新充值。服务只返回与服务端密钥模式匹配的[Stripe 公钥](https://docs.stripe.com/keys)，测试使用 `pk_test_`，正式环境使用 `pk_live_`。填错类型或混用环境时公钥返回空字符串，新建充值返回 503。仍须确认两把密钥属于同一商户及环境。生产模式配置密钥但缺失回调密钥时拒绝启动。
- 现有报价是美元分。`SUPPORTED_STRIPE_CURRENCIES` 默认仅含 usd。增加币种需要独立定价和最小货币单位规则，单独增加白名单无效。历史订单继续按各自成交时的金额和币种校验。
- 支付方回调地址为 `POST /api/v1/webhooks/stripe`。启用 `payment_intent.succeeded`、`payment_intent.payment_failed`、`payment_intent.canceled`、`refund.created`、`refund.updated`、`refund.failed` 和 `charge.dispute.created`、`charge.dispute.updated`、`charge.dispute.closed`。保留 `charge.refund.updated` 兼容。原始请求体通过签名验证后才能处理。成功和重复投递都返回 200。处理失败返回 500 供重投。数据库保留事件 ID、摘要、处理状态和错误代码。
- 原路退款写入需显式配置 `STRIPE_OPERATOR_REFUNDS=1`，默认关闭。关闭写入仍接收退款回调。请先在支付方的独立测试环境核对回调投递和运营权限。

## 充值与冲回

创建请求给出 tier、idempotencyKey，只有 custom 档位需要 customAmount。使用 8 到 200 个可打印的非空格 ASCII 字符作为键。重试沿用原键和报价。外部调用的本地执行权五分钟后可接管，旧执行者失去写回权。首次操作经过 23 小时仍未确认时拒绝再次发起，先核对提供商记录。只在授权返回中提供 clientSecret，幂等表仅保存付款引用和金额。

支付成功、主动确认和签名回调按订单串行化。订单金额、支付标识、币种和提供商返回的归属信息必须一致。钱包入账、流水和订单更新一起提交。退款早于成功通知时先记录退款，到账时在同一事务处理冲回。支付成功状态表示原始付款结果，净额以明细中的冲回、冻结和待追回金额为准。

| 字段 | 含义 |
| --- | --- |
| refundedAmount、chargebackAmount | 已确认的退款和败诉金额，单位为成交币种的最小单位 |
| reversedCoins | 已实际冲回的虾币 |
| heldCoins | 因处理中退款、争议或欠款预留的虾币，包含 unrecoveredCoins |
| unrecoveredCoins | 已确认应冲回但因余额不足未收回的虾币 |
| awaitingProvider | 运营已申请，尚未取得支付方退款标识 |

按累计确认金额占原支付金额的比例，用整数向下取整计算应冲回虾币。累计冲回上限是原始到账额。2,999 美分购买的 3,000 虾币，退款 1,500 美分冲回 1,500 虾币，再退款 1,499 美分冲回剩余 1,500 虾币。争议胜诉释放额度，败诉按确认金额冲回。银行退回已发起的退款后恢复相应余额。处理过程中只计算与已记金额之差。

## 运营流程

1. `GET /admin/recharge/orders` 默认筛选冻结或争议中的订单，可传 userId、limit、offset。用 `attentionOnly=false` 查询完整历史。钱包可用额为余额减冻结额，最低为零。普通消费、订阅和用量结算不得使用预留金额。
2. 退款请求携带 amount、expectedRefundedAmount、reason、idempotencyKey。amount 表示本次退款的最小货币单位，expectedRefundedAmount 必须等于最近读取的 refundedAmount。仅处理已付款、无争议、无冲突且仍可预留对应余额的订单。服务先提交预留再调用支付方。请求返回时检查 reversals 中的 state，pending 仍需等待回调。
3. 如果外部请求超时，保持冻结并使用原键重试。复核接口携带 reason 和新的 idempotencyKey，获取原始支付、全部退款和争议后一起入账。支付方无记录且申请已超过 24 小时，复核才会取消未确认预留。带支付方标识的待处理退款只随支付方结果变化。迟到的有效凭据仍会入账。
4. 已消费余额不足以冲回时记录风险项。账户后续获得足额资金时由运营复核并清理剩余欠款。复核不会向支付方再次请求扣款或退款。一次复核的幂等键仅能处理一次，重新复核使用新键。
5. 钱包对账返回流水合计、实际余额、未解释冻结和差额。`rentalHolds` 单列[租用 Bot 的待结消息预留](rentals.md)，与支付方冻结和已收押金分开核对。差额需查明来源。确需人工纠错时向 adjustments 传 userId、非零有符号 delta、reason、idempotencyKey。单笔绝对值上限一百万虾币。调账添加独立流水和审计记录，历史记录保留。已验证并订阅交易邮件的用户会收到[交易回执](mail-and-recovery.md)。

账号 API、完整 API 和调度器启动时检查 `wallets(user_id)`、`wallet_transactions(wallet_id, type, reference_type, reference_id)`、`commerce_idempotency_keys(actor_user_id, key, action)` 的唯一约束。缺失时报告 `DATABASE_UNIQUE_KEYS_MISSING`。先停写并核对重复记录及资金归属。不要按余额高低挑选钱包或删除重复流水。首次开户随记账事务回滚，并发入账只使用同一用户的钱包。

用户充值历史（`GET /recharge/history`）按 `nextOffset` 翻页，末页为 `null`。历史、确认、详情和运营队列使用相同的订单字段，不返回支付渠道的客户标识或支付意图标识。创建支付意图的响应只给当前付款人，客户端应保留原意图完成确认。确认请求成功表示已读取订单，只有订单号、金额与原单一致且状态为 `succeeded` 时才能提示入账。未确认的请求继续核对原单。已入账的订单直接返回当前本地记录，重复确认不依赖外部渠道在线。

[本地集成验证](../../apps/server/__tests__/billing.integration.test.ts)使用隔离 PostgreSQL、Stripe SDK 本地签名与模拟的支付方数据。支付方契约详见[退款对象](https://docs.stripe.com/api/refunds/object)、[事件类型](https://docs.stripe.com/api/events/types)和[幂等请求](https://docs.stripe.com/api/idempotent_requests)。
