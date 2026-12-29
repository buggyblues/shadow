# Shops and orders

The full-service paths below omit `/api`. All product and order operations use the shop's `id`. A Space ID identifies the Space where a shop is configured.

## Find the shop

| Request | Result |
| --- | --- |
| `GET /me/shop`, `POST /me/shop` | Read or configure your personal shop. |
| `GET /users/:userId/shop` | Find a creator's shop. |
| `GET /servers/:serverId/shop` | Resolve a Space shop. Managers update its settings with `PUT`. |
| `GET /shops/:shopId` | Read a shop by ID. |

Space categories live under `/servers/:serverId/shop/categories`. Use `GET` to list and `POST` to create. Append `/:categoryId` for `PUT` or `DELETE`. Shop managers control these changes.

## Products

- `GET /shops/:shopId/products` returns `items`, `total` and `nextOffset`. Filter with `keyword` or `categoryId` and page with `limit` and `offset`. Customers see active products. Managers can set `status` to `draft`, `archived` or `all`.
- Use `GET /products/:productId` for details and SKU selection. Managers create with `POST /shops/:shopId/products` and update with `PUT /shops/:shopId/products/:productId`. Set `status` to `active` to publish. Use `DELETE` on the same item to archive.
- Read `GET /commerce/offers/:offerId/checkout-preview` to check the current offer. Confirm the amount with the buyer before charging.

## Cart and payment

`GET /servers/:serverId/shop/cart` lists the current user's Space cart. Send `productId`, optional `skuId` and `quantity` by `POST` to add an item. Append `/:itemId` and use `PUT` for quantity changes or `DELETE` for removal.

For a purchase, send the confirmed positive integer `expectedAmount` and an `idempotencyKey` of 8–200 characters. Retry the same purchase with the same key and payload. Ask the buyer to confirm changes before making a new request.

| Purchase | Request |
| --- | --- |
| One entitlement | `POST /shops/:shopId/products/:productId/purchase`. Select `skuId` where necessary. Set `autoRenew` only with explicit consent. |
| A specific offer | `POST /commerce/offers/:offerId/purchase`. |
| A cart, bundle or physical shipment | `POST /shops/:shopId/orders` with `items` from a single shop and shipping details as needed. |

## Orders and reviews

- Buyers read `GET /orders`. Merchants read `GET /shops/:shopId/orders`. Both lists return `items` and `nextOffset`. Use `GET /orders/:orderId` for details.
- Merchants update `PUT /shops/:shopId/orders/:orderId/status` with `status` and optional `trackingNo`. Buyers can `POST /orders/:orderId/cancel` while pending or paid and `POST /orders/:orderId/complete` after shipping. Service-only orders support completion at the paid or processing stage.
- Buyers read and submit reviews at `GET` and `POST /orders/:orderId/reviews`. Each completed order allows one review per product. Send `productId`, `rating`, optional `content`, `images` and `isAnonymous`.
- `GET /products/:productId/reviews` omits buyer and order IDs. Anonymous reviews hide the author name. Merchants can `PUT /shops/:shopId/reviews/:reviewId/reply` with `reply`.

## Wallet and entitlements

`GET /wallet` returns available and frozen balances. `GET /wallet/transactions` returns `items`, `total` and `nextOffset` in one response. For a recharge, read `GET /v1/recharge/config`, create an intent with `POST /v1/recharge/create-intent` and complete the provider flow. `POST /v1/recharge/confirm` verifies payment on the server.

Read purchases with `GET /entitlements` or `GET /entitlements/by-order/:orderId`. Check access with `GET /entitlements/:entitlementId/verify`. Use `POST /entitlements/:entitlementId/cancel-renewal` to stop renewal and `POST /entitlements/:entitlementId/refund-requests` to request refund review.
