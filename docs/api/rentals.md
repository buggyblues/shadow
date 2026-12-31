# Bot 租赁、用量和争议

[业务契约](account-business.md)的接口以 `/api/v1/business` 为前缀。租客、出租方和审核人都要用本人的第一方登录会话。租赁只授予使用权，不能读取设备配置、Bot 凭据或接管所有权。完整 API 的 `/api/marketplace` 和第一方 `/api/v1/business/rentals` 复用同一组处理器和返回结构。完整 API 允许匿名查看公开商品列表和详情，其他租赁操作使用相应的[身份和权限](bot-access-policy.md)。

## 出租方管理

- `POST /rentals/listings` 提交 `title`、`baseDailyRate` 和 `messageFee`。金额为整数虾币，免费时显式填零。默认创建草稿。发布时传 `listingStatus=active`，必须绑定自己可共享的 `botId`。可选 `depositAmount`、`guidelines`、`tokenFeePassthrough`、`availableFrom` 和 `availableUntil`。时间戳须标明时区。
- `GET /rentals/my-listings` 包括草稿、暂停、在租和归档记录。`listingStatus` 控制发布，`isRented` 表示有未结清合同。`PUT /rentals/listings/:listingId` 只提交改动字段。省略字段保留原值，显式传 `null` 清空 `availableFrom` 或 `availableUntil`。解绑时将 `botId` 设为 `null` 并确保商品不处于上架状态。在租期间只能修改发布状态。暂停发布不撤销既有使用权。
- `DELETE /rentals/listings/:listingId` 删除无合同记录的商品。有历史合同时归档，有未结清合同时拒绝删除。合同详情仍以签约时的快照为准。
- 列表统一返回 `items` 和 `nextOffset`，没有下一页时后者为 `null`。`limit` 范围为 1 到 100。商品详情 `GET /rentals/listings/:listingId` 只返回公开信息，不返回设备细节。

## 从报价到退租

1. `GET /rentals/listings` 可按 `keyword`、`tags`、`deviceTier`、`osType` 和日价范围 `minPrice`、`maxPrice` 筛选。只展示可租、已上架、归当前出租方且可共享的 Bot。自己的条目、在租、待结算和争议中的条目不参与新签约。
2. `GET /rentals/listings/:listingId/quote?durationHours=48` 返回平台条款、出租方条款、押金、计价版本、服务费率、计价单位、首日手续费和本次应付 `dueNow`。时长为 1 到 8760 的整数小时。价格单位为虾币，费率使用基点。签约和约定到期时间都必须落在可用时间窗内。报价不锁库存，不承诺后续使用费的总额。
3. 用户明确同意后，`POST /rentals/contracts` 传 `listingId`、`durationHours`、`quoteId`、`agreedToTerms: true` 和 `idempotencyKey`。报价绑定租客、条目、Bot、时长和展示的条款。服务在锁定条目后复核归属、账号状态、价格、合同和时间窗。遇到 `RENTAL_QUOTE_CHANGED` 要重新报价并取得同意。押金、首日扣费、出租方入账和合同生效一起提交。
4. `GET /rentals/contracts` 可按 `role=owner` 或 `role=tenant` 筛选。双方可访问 `GET /rentals/contracts/:contractId` 和 `GET /rentals/contracts/:contractId/usage`。只返回合同快照中的公开字段。旧合同缺少的 Bot 用户 ID 留空。`effective` 考虑起止时间、状态和终止记录，不能仅凭 `status=active` 放行。
5. 双方可 `POST /rentals/contracts/:contractId/terminate`，传幂等键和可选 `reason`。关闭时结算已产生的费用、退还押金、下架并撤去租客独有的服务器权限。保留所有者和其他有效租客仍有权使用的服务器。重新上架须由出租方操作。
6. 签约、终止、举报、用量确认和争议裁决各用一个 8 到 200 字符的 `idempotencyKey`。同一指令重试保留原键，返回当前资源状态。换参数复用原键会冲突。网络中断时可按合同重新查询。

## 平台计量与额外费用

- 只有已签的历史小时合同继续按原约定结算租金和电费。日租合同签约先收首日基础费，之后按结算时的在线状态决定是否收取后续基础费。离线跳过的计费周期不会在下次上线时补扣。服务费按每笔结算金额和合同费率向上取整。
- 按条收费的 Bot 私信在写入消息的事务内累计并预留待结算金额及手续费。附件和话题沿用同一路径。失败发送和重复提交不会增加用量。编辑或删除已成功发送的消息不撤销用量。钱包的 `rentalHolds` 是待结算预留，已收押金另见流水。
- 签约、收费私信和额外 Token 扣款都检查双方账号。任何一方停用或受交易限制时停止新增收费。调度器跳过受限期间检查到的在线秒数或结算日，恢复后不补扣这些记录。已有私信只按匹配的预留结算，押金可独立退回。受限时遇到迁移 `0180` 前无预留的待收费消息，或预留与计数不符，会返回 `RENTAL_HOLD_MISMATCH`，保留原记录供核对。
- 新的收费私信先结算已到期的日费。余额不足时回滚本次结算及消息提交，补足后可以原提交 ID 重试。
- 账号入口与完整入口的内置调度器都会在启动时和每 5 分钟检查合同。配置 `SHADOW_SCHEDULER=external` 时由独立调度器运行。到期即失去新增用量的权限。到期清算只收已有的待结消息，不根据到期后的在线状态推算前一段租金。
- 完整服务的 `POST /api/marketplace/contracts/:contractId/usage` 只接受绑定 Bot 凭据和 `rental:usage:write`。它只上报用量，不能直接扣款。建议带 `usageEventId`，复用标识时起止时间、分钟和 Token 数须相同。未传标识时按这些字段去重。时长和电费不重复计费。
- 报价中含 Token 的合同记录为 `included`。约定另付且 Token 数大于零时记录为 `pending`。合同有效时，租客可查看 `pendingTokenCost`、`pendingPlatformFee`、`pendingAmount`。每千 Token 一虾币，不足千按千计算。`POST /rentals/contracts/:contractId/usage/:usageId/review` 接受 `decision`、`expectedAmount` 和幂等键。`approved` 必须匹配含手续费的金额，`declined` 要求填零。只有租客可确认，过期、争议中、已结束、已拒绝或已计费的用量都不能再扣款。
- `platform` 表示平台自行计量的用量，`legacy` 表示迁移前记录。历史记录不会进入新的确认队列。扣款和入账以同一用量 ID 对账。

## 举报与审核

双方通过 `POST /rentals/contracts/:contractId/report` 传 `violationType`、可选 `description` 及幂等键。类型为 `owner_self_use`、`tenant_abuse`、`terms_violation` 或 `other`。举报结束新增使用，结算已发生的用量，进入争议状态。双方仍可提前退租。单独举报不会产生赔付。

独立管理员通过 `GET /admin/rentals/claims?view=pending` 查看待审记录，核实证据后调用 `POST /admin/rentals/claims/:claimId/review`。传 `decision`、`expectedAmount`、`reason` 和幂等键。合同双方都不能审核自己的案件。`confirmed` 只有在租客举报出租方自用且记录与合同一致时才支付等于押金的赔偿，其他类型及 `dismissed` 填零。缺少明确举报人的历史案件不能自动判赔。余额不足会回滚本次处理，补足后可用原键重试。结论、赔付及审计共同提交，`view=resolved` 可复查。审核理由不对合同双方公开。

## SDK 与命令行

- TypeScript 使用 `getRentalQuote(id, durationHours)` 和 `signContract({listingId, durationHours, agreedToTerms: true, quoteId, idempotencyKey})`。Python 使用 `get_rental_quote(listing_id, duration_hours)` 和 `sign_contract(listing_id, duration_hours, agreed_to_terms=True, quote_id=quote_id, idempotency_key=key)`。
- 双方通过 `getContract` 或 `get_contract` 读取 `{contract, reports}`。`listRentalUsage` 和 `list_rental_usage` 读取账单。租客通过 `reviewRentalUsage` 或 `review_rental_usage` 确认或拒绝费用。终止和举报使用各自的幂等键。
- `marketplace contracts create --listing-id <id> --hours <n>` 仅取报价。用户同意后附加 `--agree-to-terms --quote-id <quoteId> --idempotency-key <key>` 提交。
- 通过 `listingStatus` 设置上架状态。重新发布前由出租方确认日租价和消息费。

## 上线与验证

排空旧写入后按顺序迁移到 `0203_rental_catalog` 或后续版本。旧费率及隐藏状态留存在 `agent_listing_retired_prices`。小时价、隐藏或缺少 Bot 的在售商品自动暂停。原小时价商品必须同时重填日价和消息费后才能重新发布。切换时一同更新完整入口、账号入口与调度器，避免旧进程继续处理用量或举报。旧交易如需复核，按合同、用量和钱包流水核对，不批量改写历史余额。

[接口联测](../../apps/server/__tests__/rental-messages.integration.test.ts)包括真实 Bot 凭据上报、跨租客报价、改价、并发签约、消息预留、无权审核、已含 Token、余额不足、提前退租和争议重试。运行步骤见[业务验收](business-verification.md)。
