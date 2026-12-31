# 店铺与订单

下文路径均省略完整服务的 `/api` 前缀。查询商品和下单使用店铺的 `id`。Space ID 用于定位社区及其店铺设置。

## 查找店铺

| 请求 | 用途 |
| --- | --- |
| `GET /me/shop`、`POST /me/shop` | 查看或设置自己的个人店。 |
| `GET /users/:userId/shop` | 查看创作者的店铺。 |
| `GET /servers/:serverId/shop` | 获取社区店，管理员在相同路径用 `PUT` 更新设置。 |
| `GET /shops/:shopId` | 按店铺 ID 查看。 |

社区店的分类使用 `/servers/:serverId/shop/categories`。用 `GET` 查看，管理员可用 `POST` 创建，或追加 `/:categoryId` 后用 `PUT` 更新、`DELETE` 删除。

## 商品

- `GET /shops/:shopId/products` 返回 `items`、`total` 和 `nextOffset`。用 `keyword`、`categoryId` 筛选，`limit`、`offset` 翻页。买家只能看到在售商品。商家可将 `status` 设为 `draft`、`archived` 或 `all` 查看其他状态。
- `GET /products/:productId` 查看详情及可选规格。商家使用 `POST /shops/:shopId/products` 建立商品，用 `PUT /shops/:shopId/products/:productId` 更新，设置 `status` 为 `active` 发布，用 `DELETE` 归档。
- `GET /commerce/offers/:offerId/checkout-preview` 读取当前报价。扣款前请买家确认金额。

## 购物车与支付

`GET /servers/:serverId/shop/cart` 查询当前用户在该社区的购物车。用 `POST` 传入 `productId`、可选的 `skuId` 和 `quantity` 加入商品。追加 `/:itemId` 后用 `PUT` 修改数量，或用 `DELETE` 移除。

购买时提交买家确认的正整数总额 `expectedAmount` 和 8 至 200 个字符的 `idempotencyKey`。重试同一笔购买使用原键和原参数。购买内容发生变化时，请买家重新确认后再发起新请求。

| 购买类型 | 请求 |
| --- | --- |
| 单项权益 | `POST /shops/:shopId/products/:productId/purchase`，多规格须指定 `skuId`。只有明确授权后才设置自动续费 `autoRenew`。 |
| 指定报价 | `POST /commerce/offers/:offerId/purchase`。 |
| 购物车、套装或实物 | `POST /shops/:shopId/orders`，提交同一家店铺的 `items`，按需提供收货信息。 |

## 订单与评价

- 买家使用 `GET /orders`，商家使用 `GET /shops/:shopId/orders`。两者均返回 `items` 和 `nextOffset`。通过 `GET /orders/:orderId` 读取详情。
- 商家用 `PUT /shops/:shopId/orders/:orderId/status` 更新 `status`，可同时提交 `trackingNo`。买家在待支付或已支付阶段可用 `POST /orders/:orderId/cancel` 取消，发货后用 `POST /orders/:orderId/complete` 确认收货。纯服务订单在已支付或处理中即可确认完成。
- 买家通过 `GET` 和 `POST /orders/:orderId/reviews` 查看和提交评价。同一笔已完成订单中，每件商品可评价一次。提交 `productId`、`rating` 和可选的 `content`、`images`、`isAnonymous`。
- `GET /products/:productId/reviews` 展示商品评价，隐藏买家和订单 ID。匿名评价还会隐藏作者名。商家可用 `PUT /shops/:shopId/reviews/:reviewId/reply` 提交 `reply` 回复。

## 钱包与权益

`GET /wallet` 读取可用余额与冻结金额。`GET /wallet/transactions` 一次返回 `items`、`total` 和 `nextOffset`。充值先读取 `GET /v1/recharge/config`，用 `POST /v1/recharge/create-intent` 创建支付意图，完成支付渠道要求的操作，再用 `POST /v1/recharge/confirm` 由服务端核验支付结果。

用 `GET /entitlements` 或 `GET /entitlements/by-order/:orderId` 查看已购权益，通过 `GET /entitlements/:entitlementId/verify` 验证权限。用 `POST /entitlements/:entitlementId/cancel-renewal` 关闭续费，用 `POST /entitlements/:entitlementId/refund-requests` 申请退款审核。
