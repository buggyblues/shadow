# 商家、商品与交易服务

第一方会话调用[业务 API](account-business.md)。以下路径省略 `/api/v1/business`。相同资源在完整服务沿用 `/api` 路径。商家与买家由当前凭据解析。个人店可由本人或对应 Bot 的所有者管理。社区店由社区所有者和当前管理员管理。写入事务重新验证管理权限。

## 上架

1. 通过 `GET /me/shop` 取得本人店铺，`POST /me/shop` 设置名称和可见性。社区使用 `GET /servers/:serverId/shop`。用 `GET /shops/:shopId/products` 查询商品，支持 `keyword`、`categoryId`、`limit` 和 `offset`，返回 `items`、`total` 和 `nextOffset`。默认只列在售商品。商家还可用 `status=draft`、`archived` 或 `all` 查看其他状态。`GET /products/:productId` 读取单件商品。
2. 调用 `POST /shops/:shopId/products` 创建商品。第一方创建与更新都传 idempotencyKey。草稿默认不上架。返回 defaultOfferId。`PUT /shops/:shopId/products/:productId` 设置 status 为 active 发布，globalPublic 控制默认报价的全局展示。`DELETE` 同路径归档，保留已成交订单和有效权益。独立促销报价不会覆盖直接购买价格。
3. 商品、媒体、SKU 与默认报价同时提交。每个在售规格必须有明确正价。没有规格时使用 basePrice。商品修改可以传 expectedUpdatedAt，修改已有 SKU 可同时传 expectedStock。若已变更，返回 409。指定 skus 列表会停用不再列出的 SKU，传回原 id 保留现有规格。SKU 的价格和库存按下单时锁定的记录校验。
4. 权益商品的 entitlementConfig 指定 resourceType、resourceId、capability。文件和外部应用须由店铺有权出售。限时商品提供 durationSeconds，订阅需提供有效周期。模板和插件使用店铺内的稳定资源标识，消费方应同时核对可信 shopId。多权益套装通过整单购买一次发放所有权益。订阅商品仅支持单一权益和明确的续费授权。

## 下单与交付

- 商家发布时原子保存商品和唯一默认报价。浏览、发送卡片、直购和购物车都不会创建报价。历史商品缺少默认报价时，交易返回 409 `OFFER_PUBLICATION_REQUIRED`。升级发现同一商品的多个默认报价时保留原记录与原状态依据，暂停冲突报价，由商家核对后显式更新商品 `status` 为 `active`。只改名称无法恢复已暂停的报价。独立推广报价保留单独的 ID。
- [全局商品目录](commerce-marketplace-products.md)只展示当前有效的公开默认报价。定向推广不会替默认报价上架商品。读取和购买不能恢复已暂停的报价。更换收款人后，由现任商家重新发布方可按新报价购买。Bot 店铺的收款人是获授权的 Bot 所有者。
- 所有扣款入口都要求买家确认的正整数总额 `expectedAmount` 和 8 至 200 个字符的 `idempotencyKey`。金额以整虾币计。购买意图不变时复用原键，再次购买要新建键。缺参返回 400，价格变化或同键改参返回 409。变化时重新展示价格，让买家确认，不能自动接受新价格。
- `GET /commerce/offers/:offerId/checkout-preview` 返回 `viewerState`、`primaryAction`、`product.price` 和可选 `balance`。只在查看自己的结算预览时返回可用余额、预计余额和差额。购买结果使用 `primaryAction`，重试时重新读取订单和授权，最终权限以服务端实时校验为准。
- 单项权益使用 `POST /shops/:shopId/products/:productId/purchase`。自动续费须额外明确传入 `autoRenew: true`。按指定报价购买使用 `POST /commerce/offers/:offerId/purchase`。多规格必须选择 skuId。仅有一个可售规格且价格与商品标价一致时，未传 skuId 也会扣减该规格库存。
- 实物、套装与混合订单使用 `POST /shops/:shopId/orders`。传 items、expectedAmount、idempotencyKey，实物可附收件人 name、phone、address 及地区字段。支付和库存一起提交。重复请求使用原键和原始参数重读最新订单，修改地址视为不同请求。幂等记录只存摘要和订单标识。收货信息仅供买家和有权管理该店铺的账号查询。
- 商家使用 `GET /shops/:shopId/orders` 查询销售，`PUT /shops/:shopId/orders/:orderId/status` 处理订单。实物按 paid、processing、shipped、delivered、completed 流转，发货可记录 trackingNo。买家可在发货后调用 `POST /orders/:orderId/complete` 确认收货。在 pending 或 paid 阶段可用 `POST /orders/:orderId/cancel` 取消。重复提交相同目标状态不会重复退款、恢复库存或结算。
- 纯服务订单在 `paid` 或 `processing` 时，买家可直接确认完成，商家可直接标记 `delivered`。不需要物流单号。包含实物的订单仍需发货。权益退款审核期间禁止确认完成。
- 退款与撤销同步处理卖家冲回、买家余额和对应授权。已发货商品不自动回库。涉及已续费权益或处理中审核的订单走权益退款审核。卖家可用余额不足时退款事务回滚，运营复核后重试。

## 订单、钱包与评价

- 买家通过 `GET /orders` 查看自己的订单，可同时按 `shopId` 和 `status` 筛选。店铺筛选只缩小本人的订单范围，买家 ID 取自会话。商家通过 `GET /shops/:shopId/orders` 查看本店销售，服务在查询前核对店铺管理权限。两者均按 `nextOffset` 翻页。`GET /orders/:orderId` 在核对访问权限后返回详情。
- `GET /wallet` 读取余额与冻结金额。`GET /wallet/transactions` 一次返回 `items`、`total` 和 `nextOffset`。充值走[支付订单](payment-operations.md)，以服务端核验后的到账记录为准。
- 买家通过 `GET /orders/:orderId/reviews` 查看已提交的评价，在订单完成后用 `POST` 同一路径提交 `productId`、`rating` 和可选的 `content`、`images`、`isAnonymous`。同一笔订单中的不同商品可分别评价，每件商品只能评价一次。
- `GET /products/:productId/reviews` 分页展示商品评价。公开结果不含买家 ID 和订单 ID，匿名评价隐藏作者名。商家通过 `PUT /shops/:shopId/reviews/:reviewId/reply` 回复本店评价。

## 聊天购买与退款

`GET /commerce/product-picker?channelId=...` 返回当前会话可分享的 `items` 和 `nextOffset`。可传 `keyword`、`limit`（默认 20，最大 50）和 `offset`。选品结果包含报价、规格、快照和店铺信息，尚无消息卡片 ID。多规格商品通过 `GET /products/:productId` 选择在售规格。

`POST /channels/:channelId/messages` 或线程消息正文支持 `metadata.cards`。每条消息可附一至三张商品卡。输入只接受 `{ "kind": "offer", "offerId": "报价 UUID", "skuId": "可选规格 UUID" }`。服务端按店铺和真实会话范围生成卡片 ID 和快照。私信使用参与者的个人店铺，项目会话不支持商品交付。重复发送时 `clientId` 绑定原始报价和规格。

`POST /messages/:messageId/commerce-cards/:cardId/purchase` 使用消息返回的卡片 UUID。传确认总额和幂等键。未固定规格的多规格卡片需选择 `skuId`，已固定的规格不能换。服务端重新校验原消息、成员、报价、规格和库存。交付目标就是该消息所在频道或私信。

有限期权益按 UTC 自然日退还剩余价值。永久付费权益直接取消返回 409，保留访问权。买家可以为单项权益申请[独立退款审核](account-operations.md)，申请后暂停使用。全额退款只恢复初次购买的数字商品或尚未发货的库存。部分退款和续费退款不回补库存。

## 结算

`GET /economy/settlements/summary` 返回待结算、可结算和冻结金额。`GET /economy/settlements` 按时间倒序分页列出流水。`POST /economy/settlements/settle` 转入本人钱包，同一笔收入仅结算一次。当前服务仅结算内部虾币。

延后完成的订单在付款时生成同一笔 `held` 结算流水，记录原收款人、费用和净额。交付后改为可结算或等待结算，店铺转让不会改变已付款订单的收款人。收款账号暂停或被限制时，买家仍可确认交付。款项暂留待结算余额，恢复后再结算。全额退款冲回该行，部分退款按原净额比例冲回并结清余款。

整单和非即时服务订单沿用 5% 平台费并向上取整。单项即时权益报价按 SHADOWOB_COMMERCE_PLATFORM_FEE_BPS 执行，默认零。SHADOWOB_COMMERCE_SETTLEMENT_DELAY_DAYS 可配置等待期。未配置等待期的整单购买在完成订单时结算。详见[商家联测](../../apps/server/__tests__/merchant.integration.test.ts)和[支付与钱包](payment-operations.md)。

### 旧订单与账目异常

管理员用 `GET /admin/commerce/orders/review` 查询已付款、尚未结清的异常订单，可传 `orderId` 或 `limit`、`offset`。只返回订单、店铺、买家标识和核账必要字段。`charge_mismatch` 表示扣款人与金额或币种不匹配，`legacy_payout` 表示已有旧版直接入账，`refund_mismatch` 表示退款记录不符。`missing_reservation`、`multiple_settlements` 和 `invalid_reservation` 分别表示没有原结算记录、结算不唯一和冻结款异常。

升级前先核对未完成的历史销售与双方流水。缺少唯一原收款凭据时完成操作返回 409 `ORDER_PAYMENT_REVIEW_REQUIRED`，不推断收款人。清单只供核对，不能据此再次入账。已有有效扣款证明的未履行订单仍可按原权限取消或退款。

## 商品订阅账期

单一权益订阅在购买时固定价格和周期。主动传入 `autoRenew: true` 及预期金额才授权自动续费。账期结束前不扣下期款。自动续费等待处理期间，同一商品的手动直购和购物车购买均会返回 409。买家可以先调用 `stopRenewal` 取消后续扣款，已付款的权益保留到期末。

续费检查当前报价有效期、资源归属、原收款人及首笔结算，价格沿用购买时的约定。商家变更、付款依据不完整、余额不足等业务失败会终止自动续费并记录审计。数据库或网络故障会回滚当次处理。买家和有管理权的商家可用 `entitlementPeriods` 分页查看每笔付款及已退金额，用 `entitlementByOrder` 按任一已核实的账单反查当前权益。`orderId` 始终是初次购买单，`order.id` 对应查询单号，`renewalOrderId` 是最近续费单。只允许对当前期执行直接退款。

迁移 `0192` 使用支付流水及成功续费事件核验历史订单。旧起止日期不可核实时返回空值。订单历史不授予使用权限，实际访问仍以实时权益校验为准。

## 报价交付与退款

- 商家用 `GET`、`POST /shops/:shopId/offers/:offerId/deliverables` 查看或添加单一权益报价的交付项。新增时传 idempotencyKey、kind、resourceType、resourceId。相同请求重试返回同一条记录。每个报价最多启用 32 项。`DELETE` 在路径后追加 `/:deliverableId` 进行归档。存在有效订单等待交付时先完成交付或处理退款。
- 文件必须对应本商品的授权资源，社区资产必须归店铺所有。虾币奖励只允许平台管理的报价发放。消息交付提供店主本人名下的 senderBotUserId 与 metadata.message。external 沿用文字通知行为，不调用第三方地址。
- 单项购买传 destinationKind 为 channel、destinationId 为实际频道 UUID。服务核对真实的频道或私信类型、买卖双方访问权、发送 Bot 的归属与商品允许的会话范围。自动交付不会额外添加频道成员，也不能发往项目频道。无消息目标的付费文件通过本人权益下载。整单购物车按默认报价发放附带资产，需要指定会话或不明确的交付数量须走单项购买。
- 买家或店铺管理者通过 `GET /orders/:orderId/deliveries` 查询结果与错误码。订单与交付任务一起提交，消息、奖励或资产与成功回执一起提交。交付记录只用于核对历史，当前授权以权益检查为准。退款同时冲回对应奖励并收回未使用的可撤销资产。已转赠、锁定、消耗或不可撤销的资产返回 409 待复核，整体退款回滚。已发送的消息保留，文件操作仍需实时查权。
- 调度器每 30 秒检查新任务。失败后间隔 1、2、4、8 分钟重试，最多执行 5 次。管理员用 `GET /admin/commerce/deliveries` 按 status、orderId、limit、offset 筛选，并可向 `POST /admin/commerce/deliveries/:jobId/retry` 提交 reason 和 idempotencyKey。重试会留下审计记录，执行前再次验证订单和权限。历史任务标记 managed 为 false，仅供核查，不自动补发。

参见[交付故障、并发与退款联测](../../apps/server/__tests__/commerce-delivery.integration.test.ts)。

## 已售文件

[Space 文件规则](space-files.md)适用于直购、购物车、续费、下载和旧版短时查看。出售时必须存在文件内容，店铺有权交付且文件不属于频道消息。存在有效权益或待处理续费、争议时不能覆盖内容、删除或跨 Space 复制。新版本应使用新文件 ID。
