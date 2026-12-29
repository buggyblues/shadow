# 社区资产、赠送和打赏

使用[第一方会话](account-business.md)。路径省略 `/api/v1/business`。完整服务沿用 `/api` 及各类凭据原有的经济权限。所有金额均为整数虾币。发送人、资产持有人由当前凭据决定。收款人使用稳定用户 UUID。

## 店铺资产

商家通过 `/shops/:shopId/assets` 管理店铺发行的徽章、礼物、兑换券、服务券、收藏品、内容凭证和奖励标记。GET 分页列出店内定义，POST 新建。PATCH 在路径后追加 `/:assetDefinitionId`。第一方写入均提供 idempotencyKey。

- 发行人、归属店铺和资产类型由服务维护。发布为 active 后可绑定[商品交付](merchant.md)。店铺的 reward 类型只是店内资产，不能据此向任何钱包发币。
- 发放后禁止更改 giftable、transferable、consumable、revocable 和 expiresAfterDays。商品要变更条件时应发行新的资产定义。暂停或归档定义会停止新发放。
- `GET /economy/assets` 和 `GET /economy/assets/:grantId` 返回本人的资产及其发行信息。POST 在详情路径后加 `/lock`、`/unlock`、`/consume` 或 `/revoke`，传 idempotencyKey。锁定后暂时不能消费和赠送。消费扣除该记录的全部剩余数量。撤销只适用于可撤销的资产。
- 读取、消费和赠送都即时检查到期时间。调度器按分钟处理到期记录，与转移流水及审计同事务提交。发生退款时按原订单和交付记录核验资产。

## 交易

| 调用 | 输入和行为 |
| --- | --- |
| `POST /economy/tips` | recipientUserId、amount、idempotencyKey，可附 message 和 context。context 通常只作来源说明，Bot 打赏须核对归属。 |
| `POST /economy/gifts` | recipientUserId、idempotencyKey 和至少一种礼物。assets 每项为 assetGrantId、quantity，单次最多 20 个不同的可赠送资产。currencies 每项为 currencyCode 和 amount，币种为 shrimp_coin。 |
| `GET /economy/tips` 和 `GET /economy/gifts` | direction 默认 received，传 sent 查发出的记录。按创建时间倒序。礼物包含逐项明细。 |

分页参数为 limit 和 offset，默认 30 条，最多 100 条，nextOffset 为空表示结束。用户可分别使用相同的请求标识，同一操作重放时收件人、金额、留言、来源及礼物清单须保持一致。旧版没有请求摘要的历史交易遇到重放会返回 409，请通过交易记录核对。

收款方为人类账号，直接填写 Bot 账号返回 `HUMAN_RECIPIENT_REQUIRED`。在共同 Space 的成员列表里选择 Bot 后，将 `creator.uid` 填入 `recipientUserId`，`context.kind` 填 `bot`，`context.id` 填 `bot.id`。新扣款须核对 Bot、创作者与共同 Space 成员资格。离开后仍可以相同请求标识读取已付回执。收款方有变化时请求失败，需要付款人重新选定创作者。

双方账号暂停状态、交易限制和拉黑关系在扣款事务内复核。禁止自己向自己转款。限额以 UTC 自然日计算。SHADOWOB_MAX_TIP_AMOUNT、SHADOWOB_TIP_DAILY_AMOUNT_LIMIT、SHADOWOB_TIP_DAILY_COUNT_LIMIT 和 SHADOWOB_TIP_CONTEXT_DAILY_COUNT_LIMIT 默认分别为 100000、1000000、100 和 20。SHADOWOB_GIFT_MAX_CURRENCY_AMOUNT 与 SHADOWOB_GIFT_DAILY_COUNT_LIMIT 默认为 1000000 和 100。

虾币先计入[收款方结算](merchant.md)，扣费与等待期采用统一结算配置。钱包扣款、礼物明细、资产转移、结算与审计任一步失败都会回滚。见[真实数据库联测](../../apps/server/__tests__/social-transfers.integration.test.ts)。
