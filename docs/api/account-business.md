# 第一方云端业务 API

从 `packages/contracts/account-business.v1.json` 生成。部署前执行 `pnpm check:cloud` 和 [`pnpm test:business`](business-verification.md)。

固定前缀为 `/api/v1/business`。使用同源第一方会话，写请求带已配置的 Origin。除商品文件、附件与头像上传使用 multipart/form-data 外，请求主体使用 JSON。拒绝 Authorization 与环境会话混用。计价单位为整数虾币，支付渠道金额使用最小货币单位。

TypeScript、浏览器和 Python 均使用 `client.business`。按路径顺序传入标识符，再传一个查询或请求对象。请求对象字段使用表中原始名称。所有者、买家、操作员和当前会话均由服务端解析。

重复提交同一次购买或充值须复用原 `idempotencyKey`。更换商品、币种或选项需要新键。余额不足返回 402，权限不足返回 403，并发冲突返回 409。分页每页 1 到 100 条，订单返回 nextOffset，消息使用 cursor。

好友建议按公开昵称或账号匹配，@ 开头只匹配账号。每次最多十人，不包含邮箱、在线状态、自己、机器人、停用账号及任一方向已屏蔽的用户。用户明确确认后用用户 ID 发出申请。私信列表中的 unreadCount 只计算主会话内其他人的消息。
下载商品文件时，当前会话必须仍持有该文件的有效权益。下载会话附件要求当前仍有频道访问权。附件和交付文件响应采用 application/octet-stream，商品展示图采用 image/webp。展示图独立上传（8 MiB 以内 PNG、JPEG 或 WebP），只允许店主管理或可见店铺的在售商品展示。用 listShopFiles 的 purpose=image 管理展示图，默认只列交付文件。浏览器及 TypeScript 获取 Response，Python 获取原始字节。资源查询须使用可信目录提供的 shopId，店铺间同名资源互不授权。

| 方法与相对路径 | TypeScript | Python | 输入 | 成功 | 输出 |
| --- | --- | --- | --- | --- | --- |
| `GET /account` | account | account | — | 200 | Account |
| `GET /orders` | listOrders | list_orders | BuyerOrderQuery | 200 | OrderList |
| `GET /access` | checkAccess | check_access | QueryAccess | 200 | Access |
| `GET /friends` | friends | friends | — | 200 | Friend[] |
| `GET /friends/pending` | pending | pending | — | 200 | Friend[] |
| `GET /friends/sent` | sent | sent | — | 200 | Friend[] |
| `POST /friends/request` | requestFriend | request_friend | User | 201 | Relationship |
| `POST /friends/:id/accept` | acceptFriend | accept_friend | — | 200 | Relationship |
| `POST /friends/:id/reject` | rejectFriend | reject_friend | — | 200 | Action |
| `DELETE /friends/:id` | removeFriend | remove_friend | — | 200 | Action |
| `GET /channels/dm` | conversations | conversations | — | 200 | Channel[] |
| `POST /channels/dm` | openDirect | open_direct | User | 201 | Channel |
| `GET /servers/:serverId/channels` | channels | channels | — | 200 | Channel[] |
| `GET /channels/:id/voice/state` | voiceState | voice_state | — | 200 | VoiceState |
| `POST /channels/:id/voice/join` | joinVoice | join_voice | Voice | 200 | VoiceJoin |
| `POST /channels/:id/voice/renew` | renewVoice | renew_voice | VoiceClient | 200 | VoiceRenewal |
| `POST /channels/:id/voice/leave` | leaveVoice | leave_voice | VoiceClient | 200 | VoiceLeave |
| `GET /channels/:channelId/messages` | messages | messages | HistoryQuery | 200 | Messages |
| `GET /channels/:channelId/messages/around/:messageId` | around | around | — | 200 | Messages |
| `POST /channels/:channelId/messages` | send | send | SendMessage | 201 | Message |
| `GET /messages/:id` | message | message | — | 200 | Message |
| `POST /messages/:id/reactions` | react | react | Reaction | 201 | ReactionRecord |
| `GET /messages/:id/reactions` | reactions | reactions | — | 200 | ReactionGroup[] |
| `GET /threads/:id/messages` | threadMessages | thread_messages | HistoryQuery | 200 | Message[] |
| `POST /threads/:id/messages` | reply | reply | SendMessage | 201 | Message |
| `GET /membership/me` | membership | membership | — | 200 | Membership |
| `POST /membership/redeem-invite` | redeemInvite | redeem_invite | Redeem | 200 | Membership |
| `GET /wallet` | getWallet | get_wallet | — | 200 | Wallet |
| `GET /wallet/transactions` | getWalletTransactions | get_wallet_transactions | TransactionQuery | 200 | TransactionPage |
| `GET /me/shop` | myShop | my_shop | — | 200 | Store |
| `POST /me/shop` | updateShop | update_shop | ShopUpdate | 200 | Store |
| `GET /users/:userId/shop` | creatorShop | creator_shop | — | 200 | Store |
| `GET /shops/:shopId` | shop | shop | — | 200 | Store |
| `GET /shops/:shopId/products` | listProducts | list_products | CatalogQuery | 200 | Catalog |
| `GET /products/:productId` | getProduct | get_product | — | 200 | Product |
| `GET /shops/:shopId/offers` | managedOffers | managed_offers | FindOffers | 200 | ActiveOffers |
| `GET /commerce/offers/:offerId/checkout-preview` | preview | preview | PreviewQuery | 200 | CheckoutPreview |
| `POST /commerce/offers/:offerId/purchase` | buyOffer | buy_offer | Buy | 201 | Purchase |
| `POST /shops/:shopId/products/:productId/purchase` | buyProduct | buy_product | Buy | 201 | Purchase |
| `GET /orders/:orderId` | getOrder | get_order | — | 200 | PurchaseOrder |
| `GET /entitlements/:entitlementId/download` | downloadPurchase | download_purchase | — | 200 | binary |
| `GET /entitlements` | entitlements | entitlements | — | 200 | Entitlement[] |
| `GET /entitlements/:entitlementId` | entitlement | entitlement | — | 200 | Entitlement |
| `GET /entitlements/:entitlementId/verify` | verify | verify | — | 200 | GrantVerification |
| `POST /entitlements/:entitlementId/cancel-renewal` | stopRenewal | stop_renewal | Reason | 200 | Cancellation |
| `POST /entitlements/:entitlementId/cancel` | cancel | cancel | Reason | 200 | Cancellation |
| `GET /servers/:serverId/shop` | communityShop | community_shop | — | 200 | Store |
| `GET /servers/:serverId/shop/cart` | cart | cart | — | 200 | CartEntry[] |
| `POST /servers/:serverId/shop/cart` | addCartItem | add_cart_item | CartItem | 201 | CartLine |
| `PUT /servers/:serverId/shop/cart/:itemId` | updateCartItem | update_cart_item | Quantity | 200 | CartChange |
| `DELETE /servers/:serverId/shop/cart/:itemId` | deleteCartItem | delete_cart_item | — | 200 | Action |
| `GET /recharge/config` | rechargeConfig | recharge_config | — | 200 | PaymentConfig |
| `GET /recharge/history` | rechargeHistory | recharge_history | PageQuery | 200 | PaymentHistory |
| `POST /recharge/create-intent` | createPayment | create_payment | Recharge | 201 | PaymentIntent |
| `POST /recharge/confirm` | confirmPayment | confirm_payment | Confirm | 200 | Payment |
| `GET /admin/stats` | statistics | statistics | — | 200 | Stats |
| `POST /entitlements/:entitlementId/refund-requests` | requestRefundReview | request_refund_review | ReviewRequest | 201 | Review |
| `POST /entitlement-review/:requestId/decision` | decideRefund | decide_refund | ReviewDecision | 200 | Review |
| `POST /orders/:orderId/complete` | completeOrder | complete_order | — | 200 | PurchaseOrder |
| `GET /resources` | resources | resources | ResourceQuery | 200 | ResourcePage |
| `GET /membership/plans` | membershipPlans | membership_plans | PageQuery | 200 | MembershipPlans |
| `GET /membership/subscriptions` | subscriptions | subscriptions | PageQuery | 200 | SubscriptionHistory |
| `POST /membership/subscriptions` | subscribe | subscribe | Subscribe | 201 | Subscription |
| `PUT /membership/subscriptions/:subscriptionId/renewal` | setRenewal | set_renewal | Consent | 200 | Subscription |
| `GET /admin/membership/plans` | allMembershipPlans | all_membership_plans | PageQuery | 200 | MembershipPlans |
| `POST /admin/membership/plans` | publishPlan | publish_plan | PublishPlan | 201 | MembershipPlan |
| `POST /admin/membership/plans/:planId/retire` | retirePlan | retire_plan | RetirePlan | 200 | MembershipPlan |
| `GET /admin/membership/subscriptions` | userSubscriptions | user_subscriptions | UserPageQuery | 200 | SubscriptionHistory |
| `POST /admin/membership/subscriptions/:subscriptionId/refund` | refundSubscription | refund_subscription | RefundPeriod | 200 | Subscription |
| `GET /rewards/points` | points | points | PageQuery | 200 | PointLedger |
| `GET /admin/points` | userPoints | user_points | UserPageQuery | 200 | PointLedger |
| `POST /admin/points/adjustments` | adjustPoints | adjust_points | AdjustPoints | 201 | PointEntry |
| `GET /mailbox` | mailbox | mailbox | — | 200 | Mailbox |
| `POST /mailbox/verification` | requestEmailVerification | request_email_verification | RequestCode | 202 | CodeSent |
| `POST /mailbox/verify` | verifyEmail | verify_email | Verification | 200 | Mailbox |
| `PUT /mailbox/preferences` | setMailPreferences | set_mail_preferences | MailPreferences | 200 | Mailbox |
| `GET /wallet/receipts/:transactionId` | transactionReceipt | transaction_receipt | — | 200 | Receipt |
| `POST /wallet/receipts/:transactionId/retry` | retryReceipt | retry_receipt | — | 202 | Receipt |
| `GET /admin/wallet/receipts` | receiptQueue | receipt_queue | — | 200 | DeliverySummary |
| `GET /recharge/orders/:orderId` | rechargeDetail | recharge_detail | — | 200 | PaymentDetail |
| `GET /admin/recharge/orders` | paymentQueue | payment_queue | PaymentFilter | 200 | PaymentQueue |
| `GET /admin/recharge/orders/:orderId` | paymentReview | payment_review | — | 200 | PaymentDetail |
| `POST /admin/recharge/orders/:orderId/reconcile` | reconcilePayment | reconcile_payment | ReviewPayment | 200 | PaymentDetail |
| `GET /admin/wallet/audit` | walletAudit | wallet_audit | WalletOwner | 200 | WalletAudit |
| `POST /admin/wallet/adjustments` | adjustWallet | adjust_wallet | WalletAdjustment | 201 | Transaction |
| `POST /admin/recharge/orders/:orderId/refund` | refundPayment | refund_payment | RefundPayment | 200 | PaymentDetail |
| `POST /shops/:shopId/products` | createProduct | create_product | CreateProduct | 201 | Product |
| `PUT /shops/:shopId/products/:productId` | updateProduct | update_product | EditProduct | 200 | Product |
| `DELETE /shops/:shopId/products/:productId` | archiveProduct | archive_product | — | 200 | Action |
| `GET /shops/:shopId/orders` | listShopOrders | list_shop_orders | OrderQuery | 200 | OrderList |
| `POST /shops/:shopId/orders` | placeOrder | place_order | ShopOrder | 201 | PurchaseOrder |
| `PUT /shops/:shopId/orders/:orderId/status` | updateOrderStatus | update_order_status | OrderStatus | 200 | PurchaseOrder |
| `POST /orders/:orderId/cancel` | cancelOrder | cancel_order | — | 200 | PurchaseOrder |
| `GET /economy/settlements` | settlements | settlements | PageQuery | 200 | Settlements |
| `GET /economy/settlements/summary` | settlementSummary | settlement_summary | — | 200 | SettlementSummary |
| `POST /economy/settlements/settle` | settle | settle | — | 200 | Settlements |
| `GET /shops/:shopId/offers/:offerId/deliverables` | deliverables | deliverables | — | 200 | DeliverableList |
| `POST /shops/:shopId/offers/:offerId/deliverables` | addDeliverable | add_deliverable | AddDeliverable | 201 | Deliverable |
| `DELETE /shops/:shopId/offers/:offerId/deliverables/:deliverableId` | archiveDeliverable | archive_deliverable | — | 200 | Deliverable |
| `GET /orders/:orderId/deliveries` | orderDeliveries | order_deliveries | PageQuery | 200 | FulfillmentPage |
| `GET /admin/commerce/deliveries` | deliveryQueue | delivery_queue | FulfillmentQuery | 200 | FulfillmentPage |
| `POST /admin/commerce/deliveries/:jobId/retry` | retryDelivery | retry_delivery | ReviewPayment | 200 | Fulfillment |
| `GET /shops/:shopId/assets` | assetCatalog | asset_catalog | PageQuery | 200 | AssetCatalog |
| `POST /shops/:shopId/assets` | createAsset | create_asset | NewAsset | 201 | AssetDefinition |
| `PATCH /shops/:shopId/assets/:assetDefinitionId` | editAsset | edit_asset | EditAsset | 200 | AssetDefinition |
| `GET /economy/assets` | inventory | inventory | PageQuery | 200 | AssetInventory |
| `GET /economy/assets/:grantId` | ownedAsset | owned_asset | — | 200 | OwnedAsset |
| `POST /economy/assets/:grantId/consume` | consumeAsset | consume_asset | UseAsset | 200 | AssetChange |
| `POST /economy/assets/:grantId/lock` | lockAsset | lock_asset | UseAsset | 200 | AssetChange |
| `POST /economy/assets/:grantId/unlock` | unlockAsset | unlock_asset | UseAsset | 200 | AssetChange |
| `POST /economy/assets/:grantId/revoke` | revokeAsset | revoke_asset | ReleaseAsset | 200 | AssetChange |
| `GET /economy/tips` | tips | tips | TransferQuery | 200 | TipPage |
| `POST /economy/tips` | sendTip | send_tip | SendTip | 201 | TipReceipt |
| `GET /economy/gifts` | gifts | gifts | TransferQuery | 200 | GiftPage |
| `POST /economy/gifts` | sendGift | send_gift | SendGift | 201 | GiftReceipt |
| `PATCH /channels/:id/voice/state` | updateVoice | update_voice | UpdateVoice | 200 | VoiceUpdate |
| `POST /channels/:channelId/threads` | openThread | open_thread | OpenThread | 201 | Thread |
| `GET /channels/:channelId/threads` | threads | threads | — | 200 | Thread[] |
| `GET /threads/:id` | thread | thread | — | 200 | Thread |
| `PATCH /threads/:id` | updateThread | update_thread | EditThread | 200 | Thread |
| `DELETE /messages/:id/reactions/:emoji` | removeReaction | remove_reaction | — | 200 | Action |
| `GET /admin/accounts` | operatorAccounts | operator_accounts | OperatorAccountsQuery | 200 | OperatorAccounts |
| `GET /admin/accounts/:userId/economy` | economyHistory | economy_history | PageQuery | 200 | EconomyHistory |
| `POST /admin/accounts/:userId/economy` | changeEconomyStatus | change_economy_status | ChangeEconomyStatus | 200 | EconomyHistory |
| `GET /admin/commerce/reviews` | refundQueue | refund_queue | RefundQueueQuery | 200 | RefundQueue |
| `GET /admin/commerce/reviews/:requestId` | refundCase | refund_case | — | 200 | RefundCaseDetail |
| `GET /channels/:channelId/read-state` | conversationReadState | conversation_read_state | ReadScope | 200 | ConversationReadState |
| `POST /channels/:channelId/read` | markConversationRead | mark_conversation_read | MarkConversationRead | 200 | ConversationReadState |
| `PATCH /messages/:id` | editMessage | edit_message | EditMessage | 200 | Message |
| `DELETE /messages/:id` | deleteMessage | delete_message | — | 200 | Action |
| `POST /channels/:channelId/messages/attachments` | sendAttachment | send_attachment | SendAttachment + file | 201 | Message |
| `GET /channels/:channelId/messages/:messageId/attachments/:attachmentId` | downloadAttachment | download_attachment | — | 200 | binary |
| `GET /friends/blocked` | blockedContacts | blocked_contacts | PageQuery | 200 | BlockedList |
| `PUT /friends/blocked/:userId` | blockContact | block_contact | — | 200 | Action |
| `DELETE /friends/blocked/:userId` | unblockContact | unblock_contact | — | 200 | Action |
| `DELETE /friends/sent/:id` | cancelFriendRequest | cancel_friend_request | — | 200 | Action |
| `GET /admin/rentals/claims` | rentalClaims | rental_claims | RentalClaimQuery | 200 | RentalClaimList |
| `POST /admin/rentals/claims/:claimId/review` | reviewRentalClaim | review_rental_claim | ReviewRentalClaim | 200 | RentalReview |
| `GET /rentals/listings` | rentalListings | rental_listings | RentalSearch | 200 | RentalListings |
| `GET /rentals/listings/:listingId/quote` | rentalQuote | rental_quote | RentalDuration | 200 | RentalQuote |
| `POST /rentals/contracts` | signRental | sign_rental | SignRental | 201 | RentalContract |
| `GET /rentals/contracts` | rentalContracts | rental_contracts | RentalContractQuery | 200 | RentalContracts |
| `GET /rentals/contracts/:contractId` | rentalContract | rental_contract | — | 200 | RentalDetails |
| `GET /rentals/contracts/:contractId/usage` | rentalUsage | rental_usage | PageQuery | 200 | RentalUsagePage |
| `POST /rentals/contracts/:contractId/usage/:usageId/review` | reviewRentalUsage | review_rental_usage | ReviewRentalUsage | 200 | RentalUsage |
| `POST /rentals/contracts/:contractId/report` | reportRental | report_rental | FileRentalReport | 201 | RentalReport |
| `POST /rentals/contracts/:contractId/terminate` | terminateRental | terminate_rental | TerminateRental | 200 | RentalContract |
| `PUT /account/password` | changePassword | change_password | PasswordChange | 200 | Action |
| `GET /account/oauth/accounts` | linkedIdentities | linked_identities | — | 200 | ExternalIdentity[] |
| `DELETE /account/oauth/accounts/:accountId` | unlinkIdentity | unlink_identity | — | 200 | Action |
| `GET /servers` | mySpaces | my_spaces | — | 200 | MySpace[] |
| `POST /servers` | createSpace | create_space | SpaceInput | 201 | CreatedSpace |
| `GET /servers/discover` | discoverSpaces | discover_spaces | PageQuery | 200 | Space[] |
| `GET /servers/invite/:code` | spaceInvite | space_invite | — | 200 | SpacePreview |
| `GET /servers/:id/access` | spaceAccess | space_access | — | 200 | SpaceAccess |
| `GET /servers/:id` | space | space | — | 200 | Space |
| `PATCH /servers/:id` | updateSpace | update_space | SpaceInputUpdate | 200 | Space |
| `DELETE /servers/:id` | deleteSpace | delete_space | — | 200 | Action |
| `POST /servers/:id/join` | joinSpace | join_space | SpaceInvite | 200 | Space |
| `POST /servers/:id/join-requests` | requestSpaceAccess | request_space_access | — | 200 | JoinAction |
| `PATCH /servers/join-requests/:requestId` | reviewSpaceAccess | review_space_access | JoinDecision | 200 | JoinResult |
| `POST /servers/:id/leave` | leaveSpace | leave_space | — | 200 | Action |
| `GET /servers/:id/members` | spaceMembers | space_members | — | 200 | SpaceMember[] |
| `PATCH /servers/:id/members/:userId` | updateSpaceMember | update_space_member | SpaceMemberUpdate | 200 | SpaceGrant |
| `DELETE /servers/:id/members/:userId` | removeSpaceMember | remove_space_member | — | 200 | Action |
| `POST /servers/:id/invite/regenerate` | rotateSpaceInvite | rotate_space_invite | — | 200 | SpaceInvite |
| `POST /servers/:serverId/channels` | createChannel | create_channel | SpaceChannelInput | 201 | Channel |
| `PATCH /servers/:serverId/channels/positions` | reorderChannels | reorder_channels | SpaceChannelPositions | 200 | Channel[] |
| `GET /servers/:serverId/channels/archived` | archivedChannels | archived_channels | — | 200 | Channel[] |
| `GET /channels/:id` | channel | channel | — | 200 | Channel |
| `GET /channels/:id/access` | channelAccess | channel_access | — | 200 | ChannelAccess |
| `PATCH /channels/:id` | updateChannel | update_channel | SpaceChannelInputUpdate | 200 | Channel |
| `DELETE /channels/:id` | deleteChannel | delete_channel | — | 200 | Action |
| `POST /channels/:id/join-requests` | requestChannelAccess | request_channel_access | — | 200 | JoinAction |
| `PATCH /channel-join-requests/:requestId` | reviewChannelAccess | review_channel_access | JoinDecision | 200 | JoinResult |
| `GET /channels/:id/members` | channelMembers | channel_members | — | 200 | SpaceMember[] |
| `POST /channels/:id/members` | addChannelMember | add_channel_member | User | 200 | ChannelMemberChange |
| `DELETE /channels/:id/members/:userId` | removeChannelMember | remove_channel_member | — | 200 | Action |
| `POST /channels/:id/archive` | archiveChannel | archive_channel | — | 200 | ChannelResult |
| `POST /channels/:id/unarchive` | unarchiveChannel | unarchive_channel | — | 200 | ChannelResult |
| `POST /servers/:serverId/shop/support` | openSupportTicket | open_support_ticket | SupportTicketInput | 201 | SupportTicket |
| `PUT /servers/:serverId/shop/support/bot` | setSupportBot | set_support_bot | SupportBotInput | 200 | SupportAssignment |
| `GET /invite-codes` | membershipInvites | membership_invites | PageQuery | 200 | MembershipInvite[] |
| `POST /invite-codes` | issueMembershipInvites | issue_membership_invites | IssueInvites | 201 | MembershipInvite[] |
| `PATCH /invite-codes/:id/deactivate` | deactivateMembershipInvite | deactivate_membership_invite | — | 200 | MembershipInvite |
| `DELETE /invite-codes/:id` | deleteMembershipInvite | delete_membership_invite | — | 200 | Action |
| `GET /tasks` | taskCenter | task_center | — | 200 | TaskCenter |
| `POST /tasks/:taskKey/claim` | claimTask | claim_task | — | 200 | TaskClaimResult |
| `GET /tasks/referral-summary` | referralSummary | referral_summary | — | 200 | ReferralTotals |
| `GET /tasks/rewards` | campaignRewards | campaign_rewards | PageQuery | 200 | CampaignReward[] |
| `POST /account/avatar` | uploadAvatar | upload_avatar | AvatarUpload + file | 201 | Avatar |
| `GET /oauth/apps` | oauthApps | oauth_apps | — | 200 | OAuthApp[] |
| `POST /oauth/apps` | createOauthApp | create_oauth_app | OAuthAppInput | 201 | OAuthRegistration |
| `PATCH /oauth/apps/:appId` | updateOauthApp | update_oauth_app | OAuthUpdate | 200 | OAuthApp |
| `POST /oauth/apps/:appId/reset-secret` | resetOauthSecret | reset_oauth_secret | — | 200 | OAuthNewSecret |
| `DELETE /oauth/apps/:appId` | deleteOauthApp | delete_oauth_app | — | 200 | Action |
| `GET /oauth/authorize` | oauthPrompt | oauth_prompt | OAuthAuthorizationQuery | 200 | OAuthPrompt |
| `POST /oauth/authorize` | approveOauth | approve_oauth | OAuthApproval | 200 | OAuthRedirect |
| `POST /oauth/authorize/silent` | reuseOauthConsent | reuse_oauth_consent | OAuthApproval | 200 | OAuthRedirect |
| `GET /oauth/consents` | oauthConsents | oauth_consents | — | 200 | OAuthConsent[] |
| `POST /oauth/revoke` | revokeOauthConsent | revoke_oauth_consent | OAuthRevocation | 200 | Action |
| `GET /bots` | listBots | list_bots | — | 200 | OwnedBot[] |
| `POST /bots` | createBot | create_bot | BotCreate | 201 | OwnedBot |
| `GET /bots/:id` | getBot | get_bot | — | 200 | OwnedBot |
| `PATCH /bots/:id` | updateBot | update_bot | BotUpdate | 200 | OwnedBot |
| `DELETE /bots/:id` | deleteBot | delete_bot | — | 200 | Action |
| `POST /servers/:id/bots` | addSpaceBots | add_space_bots | InstallBots | 200 | BotInstallation |
| `GET /entitlements/by-order/:orderId` | entitlementByOrder | entitlement_by_order | — | 200 | Entitlement |
| `GET /entitlements/:entitlementId/periods` | entitlementPeriods | entitlement_periods | PageQuery | 200 | EntitlementPeriod[] |
| `GET /admin/accounts/:userId/access` | accountAccessHistory | account_access_history | PageQuery | 200 | AccountAccessHistory |
| `POST /admin/accounts/:userId/access` | changeAccountAccess | change_account_access | ChangeAccountAccess | 200 | AccountAccessHistory |
| `GET /content-subscriptions` | contentSubscriptions | content_subscriptions | FeedSubscriptionQuery | 200 | FeedSubscription[] |
| `GET /content-subscriptions/defaults` | feedPreferences | feed_preferences | — | 200 | FeedPreferences |
| `PATCH /content-subscriptions/defaults` | updateFeedPreferences | update_feed_preferences | FeedPreferencesUpdate | 200 | FeedPreferences |
| `GET /channels/:channelId/content-subscription` | channelSubscription | channel_subscription | — | 200 | FeedSubscription |
| `POST /channels/:channelId/content-subscription` | subscribeChannel | subscribe_channel | — | 201 | FeedSubscription |
| `PATCH /content-subscriptions/:contentSubscriptionId` | updateContentSubscription | update_content_subscription | FeedSubscriptionUpdate | 200 | FeedSubscription |
| `DELETE /content-subscriptions/:contentSubscriptionId` | pauseContentSubscription | pause_content_subscription | — | 200 | FeedSubscriptionPaused |
| `GET /content-feed` | contentFeed | content_feed | FeedQuery | 200 | FeedPage |
| `POST /content-feed/:feedItemId/events` | recordContentEvent | record_content_event | FeedEventInput | 200 | FeedEvent |
| `POST /content-feed/read-scope` | markContentRead | mark_content_read | FeedReadScope | 200 | FeedReadCount |
| `GET /project-invitations` | projectInvitations | project_invitations | ProjectInvitationQuery | 200 | ProjectInvitationPage |
| `POST /project-invitations` | inviteToProject | invite_to_project | InviteToProject | 201 | ProjectInvitation |
| `POST /project-invitations/:id/decision` | decideProjectInvitation | decide_project_invitation | ProjectInvitationDecision | 200 | ProjectInvitation |
| `GET /discover/feed` | discoveryFeed | discovery_feed | DiscoveryQuery | 200 | DirectoryPage |
| `GET /discover/search` | searchDirectory | search_directory | DiscoveryQuery | 200 | DirectoryPage |
| `GET /discover/business` | marketplace | marketplace | MarketSearch | 200 | Marketplace |
| `GET /discover/marketplace/products` | marketplaceProducts | marketplace_products | MarketFilter | 200 | MarketProducts |
| `GET /discover/marketplace/categories` | marketplaceCategories | marketplace_categories | MarketSearch | 200 | MarketCategories |
| `GET /admin/commerce/orders/review` | reviewUnsettledOrders | review_unsettled_orders | OrderReviewQuery | 200 | OrderReviewPage |
| `GET /bots/:id/token` | getBotCredentialStatus | get_bot_credential_status | — | 200 | BotCredentialStatus |
| `POST /bots/:id/token` | rotateBotCredential | rotate_bot_credential | — | 200 | BotCredential |
| `DELETE /bots/:id/token` | revokeBotCredential | revoke_bot_credential | — | 200 | Action |
| `GET /search/messages` | searchMessages | search_messages | MessageSearchQuery | 200 | MessagePage |
| `PUT /channels/:channelId/pins/:messageId` | pinMessage | pin_message | — | 200 | Message |
| `DELETE /channels/:channelId/pins/:messageId` | unpinMessage | unpin_message | — | 200 | Message |
| `GET /channels/:channelId/pins` | pinnedMessages | pinned_messages | PageQuery | 200 | MessagePage |
| `GET /rentals/listings/:listingId` | rentalListing | rental_listing | — | 200 | RentalOffer |
| `GET /rentals/my-listings` | myRentalListings | my_rental_listings | PageQuery | 200 | OwnedRentalListings |
| `POST /rentals/listings` | createRentalListing | create_rental_listing | CreateRentalListing | 201 | OwnedRentalListing |
| `PUT /rentals/listings/:listingId` | updateRentalListing | update_rental_listing | UpdateRentalListing | 200 | OwnedRentalListing |
| `DELETE /rentals/listings/:listingId` | deleteRentalListing | delete_rental_listing | — | 200 | Action |
| `POST /messages/:messageId/commerce-cards/:cardId/purchase` | buyMessageCard | buy_message_card | BuyMessageCard | 201 | Purchase |
| `GET /entitlements/:entitlementId/refund-requests` | refundRequests | refund_requests | PageQuery | 200 | RefundProgressPage |
| `GET /commerce/product-picker` | commerceCards | commerce_cards | CardQuery | 200 | CardChoices |
| `GET /bots/:id/policies` | listBotPolicies | list_bot_policies | BotPolicyQuery | 200 | BotPolicy[] |
| `GET /bots/:id/policies/effective/:channelId` | getEffectiveBotPolicy | get_effective_bot_policy | — | 200 | BotPolicy |
| `PATCH /bots/:id/policies` | updateBotPolicies | update_bot_policies | BotPolicyChanges | 200 | BotPolicy[] |
| `DELETE /bots/:id/policies/:policyId` | deleteBotPolicy | delete_bot_policy | — | 200 | Action |
| `GET /bots/:id/chat-access` | getBotChatAccess | get_bot_chat_access | — | 200 | BotChatAccess |
| `GET /products/:productId/reviews` | listProductReviews | list_product_reviews | PageQuery | 200 | ProductReviewPage |
| `GET /orders/:orderId/reviews` | listOrderReviews | list_order_reviews | — | 200 | ProductReview[] |
| `POST /orders/:orderId/reviews` | createReview | create_review | CreateReview | 201 | ProductReview |
| `PUT /shops/:shopId/reviews/:reviewId/reply` | replyToReview | reply_to_review | ReviewReply | 200 | ProductReview |
| `GET /shops/:shopId/files` | listShopFiles | list_shop_files | ShopFileQuery | 200 | ShopFilePage |
| `POST /shops/:shopId/files` | uploadShopFile | upload_shop_file | ShopFileUpload + file | 201 | ShopFile |
| `DELETE /shops/:shopId/files/:fileId` | removeShopFile | remove_shop_file | — | 200 | Action |
| `POST /shops/:shopId/images` | uploadShopImage | upload_shop_image | ShopFileUpload + file | 201 | ShopImage |
| `GET /shops/:shopId/images/:fileId` | shopImage | shop_image | — | 200 | binary |
| `GET /friends/search` | searchPeople | search_people | ContactSearch | 200 | Person[] |

## 第一方 Socket.IO 事件

[会话订阅与撤权](conversation-events.md)使用第一方 Cookie 和同源连接。

| 事件 | 客户端上行 | 服务端下行 | 上行回执 |
| --- | --- | --- | --- |
| `conversation:watch` | ConversationWatch | — | Action |
| `conversation:changed` | — | ConversationSignal | — |
| `notification:changed` | — | empty | — |
| `project:changed` | — | empty | — |
| `turn:changed` | — | empty | — |
| `project:watch` | WatchedProject? | — | — |
| `project:typing` | WatchedProject | ProjectTyping | — |
| `auth:session-revoked` | — | SessionRevocation | — |

## 数据字段

问号表示可选字段，响应中的可选字段也可为 null。id 是 UUID，key 为 8 到 200 个字符的幂等键。object 和 unknown 保留已有扩展字段。

- `Action` 含 `ok boolean`
- `Person` 含 `id id`、`username string`、`displayName string?`、`avatarUrl string?`、`isBot boolean?`、`status string?`
- `Friend` 含 `friendshipId string`、`source string`、`user Person`、`createdAt string?`、`botId id?`、`botStatus string?`、`rentalExpiresAt string?`
- `Relationship` 含 `id id`、`status string`、`requesterId id`、`addresseeId id`、`createdAt string?`、`updatedAt string?`
- `Channel` 含 `id id`、`name string`、`kind string`、`otherUser Person?`、`lastMessageAt string?`、`type string?`、`serverId id?`、`topic string?`、`position integer?`、`isMember boolean?`、`isPrivate boolean?`、`isArchived boolean?`、`archivedAt string?`、`createdAt string?`、`updatedAt string?`、`memberPreviews ChannelMemberPreview[]?`、`lastMessagePreview ChannelMessagePreview?`、`unreadCount integer?`
- `Message` 含 `id id`、`authorId id`、`content string`、`createdAt string`、`channelId id?`、`author Person?`、`threadId id?`、`cursor string?`、`replyToId id?`、`isEdited boolean?`、`isPinned boolean?`、`updatedAt string?`、`metadata MessageMetadata?`、`attachments Attachment[]?`、`reactions ReactionGroup[]?`
- `Messages` 含 `messages Message[]`、`nextCursor string?`、`hasMore boolean?`
- `Membership` 含 `isMember boolean`、`status string`、`level integer`、`capabilities string[]`、`memberSince string?`、`source string?`、`expiresAt string?`、`subscriptionId id?`、`autoRenew boolean?`、`tier MembershipTier?`
- `Wallet` 含 `balance integer`、`frozenAmount integer`、`updatedAt string?`、`createdAt string?`
- `Account` 含 `userId id`、`operator boolean`、`membership Membership`、`wallet Wallet`
- `Transaction` 含 `id id`、`type string`、`amount integer`、`balanceAfter integer`、`note string?`、`createdAt string`、`currency string?`、`referenceId string?`、`referenceType string?`、`display TransactionDisplay?`、`counterparty TransactionParty?`、`order TransactionOrder?`、`walletId id?`
- `Payment` 含 `id id`、`status string`、`orderNo string`、`shrimpCoinAmount integer`、`usdAmount integer`、`localCurrency string?`、`userId id`、`localCurrencyAmount integer?`、`refundedAmount integer`、`chargebackAmount integer`、`reversedCoins integer`、`heldCoins integer`、`unrecoveredCoins integer`、`paidAt string?`、`createdAt string`、`updatedAt string`、`requiresAction boolean?`、`actionType string?`、`cancelledAt string?`、`failedAt string?`
- `PaymentConfig` 含 `available boolean`、`stripePublishableKey string`、`tiers RechargeTier[]`、`customAmountMin integer`、`customAmountMax integer`、`exchangeRate integer`
- `PaymentHistory` 含 `items Payment[]`、`nextOffset integer?`、`total integer`、`limit integer`、`offset integer`
- `PaymentIntent` 含 `clientSecret string`、`paymentIntentId string`、`orderNo string`、`amount PaymentQuote`
- `Store` 含 `id id`、`name string`、`description string?`、`ownerUserId id?`、`scopeKind string`、`serverId id?`、`visibility string`、`status string`、`bannerUrl string?`、`logoUrl string?`、`createdAt string?`、`updatedAt string?`
- `Product` 含 `id id`、`shopId id`、`name string`、`summary string?`、`basePrice integer`、`type string`、`billingMode string`、`entitlementConfig unknown?`、`slug string`、`status string`、`updatedAt string`、`globalPublic boolean?`、`defaultOfferId id?`、`description string?`、`tags string[]?`、`specNames string[]?`、`media ProductMedia[]?`、`skus Sku[]?`、`currency string?`、`createdAt string?`、`categoryId id?`、`avgRating integer?`、`salesCount integer?`、`ratingCount integer?`
- `Catalog` 含 `items Product[]`、`tags string[]?`、`total integer`、`nextOffset integer?`
- `PurchaseOrder` 含 `id id`、`orderNo string`、`status string`、`totalAmount integer`、`shopId id?`、`createdAt string?`、`items OrderItem[]?`、`buyerId id?`、`trackingNo string?`、`shippingAddress ShippingAddress?`、`sellerNote string?`、`buyerNote string?`、`paidAt string?`、`shippedAt string?`、`completedAt string?`、`currency string?`、`cancelledAt string?`、`updatedAt string?`、`shop PurchasedShop?`、`product OrderProduct?`
- `OrderItem` 含 `productId id`、`productName string`、`price integer`、`quantity integer`、`skuId id?`、`specValues string[]?`、`id id?`、`orderId id?`、`imageUrl string?`、`createdAt string?`
- `OrderList` 含 `items PurchaseOrder[]`、`nextOffset integer?`
- `Entitlement` 含 `usable boolean?`、`shopId id?`、`startsAt string?`、`paidFile PurchasedFile?`、`id id`、`status string`、`isActive boolean`、`resourceType string`、`resourceId string`、`capability string`、`expiresAt string?`、`nextRenewalAt string?`、`product PurchasedProduct?`、`orderId id?`、`order PurchaseOrder?`、`offer PurchasedOffer?`、`userId id?`、`productId id?`、`offerId id?`、`renewalOrderId id?`、`scopeKind string?`、`serverId id?`、`cancelledAt string?`、`revokedAt string?`、`revocationReason string?`、`cancelReason string?`、`createdAt string?`、`updatedAt string?`、`fulfillmentJobs Fulfillment[]?`、`shop PurchasedShop?`
- `PurchasedFile` 含 `id id`、`name string`
- `Purchase` 含 `order PurchaseOrder`、`entitlement Entitlement`、`provisioning Provisioning?`、`fulfillmentJobs Fulfillment[]?`、`primaryAction string`
- `Access` 含 `allowed boolean`
- `Cancellation` 含 `refundAmount integer`、`renewalCancelled boolean?`、`entitlement Entitlement`、`alreadyCancelled boolean?`
- `Stats` 含 `totalUsers integer`、`onlineUsers integer`、`totalServers integer`、`totalMessages integer`、`totalChannels integer`、`totalInviteCodes integer?`、`usedInviteCodes integer?`、`trends StatsTrends?`
- `PageQuery` 含 `limit integer?`、`offset integer?`
- `OrderQuery` 含 `limit integer?`、`offset integer?`、`status string?`
- `BuyerOrderQuery` 含 `limit integer?`、`offset integer?`、`status string?`、`shopId id?`
- `HistoryQuery` 含 `limit integer?`、`cursor string?`
- `CatalogQuery` 含 `limit integer?`、`offset integer?`、`keyword string?`、`tag string?`、`categoryId id?`、`status string?`
- `TransactionQuery` 含 `limit integer?`、`offset integer?`、`audience string?`、`direction string?`
- `QueryAccess` 含 `shopId id`、`resourceType string`、`resourceId string`、`serverId id?`、`capability string?`
- `User` 含 `userId id`
- `SendMessage` 含 `content string`、`replyToId id?`、`clientId id?`、`metadata OutgoingMetadata?`
- `Voice` 含 `clientId string?`、`muted boolean?`、`deafened boolean?`
- `Redeem` 含 `code string`
- `Buy` 含 `idempotencyKey key`、`skuId id?`、`expectedFileId id?`、`autoRenew boolean?`、`expectedAmount integer`、`destinationKind string?`、`destinationId id?`
- `Reason` 含 `reason string?`
- `Recharge` 含 `tier string`、`customAmount integer?`、`currency string?`、`idempotencyKey key`
- `Confirm` 含 `paymentIntentId string`
- `Reaction` 含 `emoji string`
- `ShopUpdate` 含 `name string?`、`description string?`、`visibility string?`
- `CartItem` 含 `productId id`、`skuId id?`、`quantity integer?`
- `Quantity` 含 `quantity integer`
- `ReviewRequest` 含 `reason string`、`evidence object?`
- `ReviewDecision` 含 `approved boolean`、`refundAmount integer?`、`note string?`
- `Review` 含 `id id`、`entitlementId id`、`status string`、`refundAmount integer?`、`requesterId id?`、`reviewerId id?`、`reason string?`、`createdAt string?`、`decidedAt string?`、`updatedAt string?`
- `Resource` 含 `key string`、`kind string`、`source string`、`state string`、`name string?`、`computerKey string?`、`machineKey string?`、`workspaceKey string?`、`parentKey string?`、`projectId string?`、`generation integer?`、`revision integer?`、`expiresAt string?`
- `ResourcePage` 含 `items Resource[]`、`nextCursor string?`、`pairedAvailable boolean`
- `ResourceQuery` 含 `kind string?`、`cursor string?`、`limit integer?`
- `MembershipPlan` 含 `id id`、`code string`、`name string`、`periodDays integer`、`priceCoins integer`、`pricePoints integer?`、`rewardPoints integer`、`available boolean`、`createdAt string`
- `MembershipPlans` 含 `items MembershipPlan[]`、`nextOffset integer?`
- `PublishPlan` 含 `code string`、`name string`、`periodDays integer`、`priceCoins integer`、`pricePoints integer?`、`rewardPoints integer?`、`idempotencyKey key`
- `RetirePlan` 含 `reason string`
- `Subscription` 含 `id id`、`userId id`、`planId id`、`status string`、`method string`、`amount integer`、`autoRenew boolean`、`reason string?`、`startedAt string`、`expiresAt string`、`updatedAt string`
- `Period` 含 `id id`、`userId id`、`subscriptionId id`、`method string`、`amount integer`、`startsAt string`、`endsAt string`、`renewal boolean`、`autoRenewAuthorized boolean`、`rewardPoints integer`、`refundedAt string?`、`createdAt string`
- `SubscriptionItem` 含 `period Period`、`subscription Subscription`、`plan MembershipPlan`
- `SubscriptionHistory` 含 `items SubscriptionItem[]`、`nextOffset integer?`
- `Subscribe` 含 `planId id`、`expectedAmount integer`、`method string`、`autoRenew boolean?`、`idempotencyKey key`
- `Consent` 含 `autoRenew boolean`、`expectedAmount integer?`、`idempotencyKey key`
- `RefundPeriod` 含 `periodId id`、`reason string`、`idempotencyKey key`
- `UserPageQuery` 含 `userId id`、`limit integer?`、`offset integer?`
- `PointEntry` 含 `id id`、`userId id`、`kind string`、`delta integer`、`balanceAfter integer`、`referenceId id`、`createdAt string`
- `PointLedger` 含 `balance integer`、`items PointEntry[]`、`nextOffset integer?`
- `AdjustPoints` 含 `userId id`、`delta integer`、`reason string`、`idempotencyKey key`
- `Mailbox` 含 `email string`、`verified boolean`、`verifiedAt string?`、`receiptEmail boolean`、`deliveryAvailable boolean`
- `RequestCode` 含 `locale string?`
- `CodeSent` 含 `ok boolean`、`expiresIn integer`、`retryAfter integer`
- `Verification` 含 `code string`
- `MailPreferences` 含 `receiptEmail boolean`
- `Receipt` 含 `transactionId id`、`type string`、`amount integer`、`currency string`、`referenceId id?`、`referenceType string?`、`createdAt string`、`delivery string`、`sentAt string?`
- `DeliveryGroup` 含 `state string`、`count integer`、`oldest string`
- `DeliverySummary` 含 `items DeliveryGroup[]`
- `PaymentReversal` 含 `id id`、`kind string`、`state string`、`amount integer`、`currency string`、`estimated boolean`、`updatedAt string`、`awaitingProvider boolean`
- `RecoveryEntry` 含 `id id`、`paymentOrderId id`、`delta integer`、`createdAt string`
- `PaymentDetail` 含 `order Payment`、`reversals PaymentReversal[]`、`entries RecoveryEntry[]`
- `PaymentQueue` 含 `items Payment[]`、`nextOffset integer?`
- `PaymentFilter` 含 `userId id?`、`attentionOnly boolean?`、`limit integer?`、`offset integer?`
- `ReviewPayment` 含 `reason string`、`idempotencyKey key`
- `WalletAudit` 含 `userId id`、`balance integer`、`frozenAmount integer`、`available integer`、`ledgerBalance integer`、`entryCount integer`、`paymentHolds integer`、`unrecoveredCoins integer`、`balanceDifference integer`、`unattributedHolds integer`、`rentalHolds integer`
- `WalletOwner` 含 `userId id`
- `WalletAdjustment` 含 `userId id`、`delta integer`、`reason string`、`idempotencyKey key`
- `RefundPayment` 含 `amount integer`、`expectedRefundedAmount integer`、`reason string`、`idempotencyKey key`
- `RechargeTier` 含 `key string`、`shrimpCoins integer`、`usdCents integer`、`label string`
- `PaymentQuote` 含 `shrimpCoins integer`、`usdCents integer`
- `ShippingAddress` 含 `name string`、`phone string`、`address string`、`city string?`、`state string?`、`zip string?`、`country string?`
- `ProductMedia` 含 `type string?`、`url string`、`thumbnailUrl string?`、`position integer?`
- `Sku` 含 `id id`、`specValues string[]?`、`price integer`、`stock integer`、`isActive boolean`、`imageUrl string?`、`skuCode string?`
- `SkuInput` 含 `id id?`、`specValues string[]?`、`price integer`、`stock integer?`、`isActive boolean?`、`imageUrl string?`、`skuCode string?`、`expectedStock integer?`
- `EditProduct` 含 `idempotencyKey key`、`expectedUpdatedAt string?`、`name string?`、`slug string?`、`type string?`、`billingMode string?`、`status string?`、`summary string?`、`description string?`、`basePrice integer?`、`specNames string[]?`、`tags string[]?`、`globalPublic boolean?`、`categoryId id?`、`entitlementConfig unknown?`、`media ProductMedia[]?`、`skus SkuInput[]?`
- `OrderStatus` 含 `status string`、`trackingNo string?`、`sellerNote string?`
- `SettlementSummary` 含 `pendingBalance integer`、`availableBalance integer`、`heldBalance integer`
- `Settlement` 含 `id id`、`sellerUserId id?`、`shopId id?`、`sourceType string`、`sourceId string`、`grossAmount integer`、`platformFee integer`、`netAmount integer`、`refundAmount integer`、`heldAmount integer`、`status string`、`availableAt string?`、`settledAt string?`、`createdAt string`、`updatedAt string?`、`errorCode string?`
- `Settlements` 含 `settlements Settlement[]`
- `ShopOrder` 含 `idempotencyKey key`、`items CartItem[]`、`shippingAddress ShippingAddress?`、`buyerNote string?`、`expectedAmount integer`
- `CreateProduct` 含 `idempotencyKey key`、`name string`、`slug string`、`type string?`、`billingMode string?`、`status string?`、`summary string?`、`description string?`、`basePrice integer?`、`specNames string[]?`、`tags string[]?`、`globalPublic boolean?`、`categoryId id?`、`entitlementConfig unknown?`、`media ProductMedia[]?`、`skus SkuInput[]?`
- `Fulfillment` 含 `id id`、`orderId id?`、`entitlementId id?`、`deliverableId id?`、`status string`、`attempts integer`、`lastErrorCode string?`、`nextRunAt string?`、`createdAt string`、`updatedAt string`、`managed boolean?`、`kind string?`、`resultType string?`、`resultId string?`、`deliveredAt string?`、`resultMessageId id?`、`senderBotUserId id?`、`destinationKind string?`、`destinationId string?`
- `FulfillmentPage` 含 `items Fulfillment[]`、`nextOffset integer?`
- `FulfillmentQuery` 含 `limit integer?`、`offset integer?`、`orderId id?`、`status string?`
- `DeliveryMetadata` 含 `message string?`、`summary string?`
- `AddDeliverable` 含 `kind string`、`resourceType string`、`resourceId string`、`senderBotUserId id?`、`metadata DeliveryMetadata?`、`idempotencyKey key`
- `Deliverable` 含 `id id`、`offerId id`、`productId id`、`kind string`、`resourceType string`、`resourceId string`、`senderBotUserId id?`、`metadata object?`、`status string`、`createdAt string`、`updatedAt string`、`deliveryTiming string?`
- `DeliverableList` 含 `items Deliverable[]`
- `AssetDefinition` 含 `id id`、`shopId id?`、`assetType string`、`name string`、`issuerKind string`、`issuerId string?`、`description string?`、`imageUrl string?`、`giftable boolean?`、`transferable boolean?`、`consumable boolean?`、`revocable boolean?`、`expiresAfterDays integer?`、`metadata object?`、`status string`、`createdAt string`、`updatedAt string`
- `AssetCatalog` 含 `assets AssetDefinition[]`、`nextOffset integer?`
- `NewAsset` 含 `assetType string`、`name string`、`description string?`、`imageUrl string?`、`giftable boolean?`、`transferable boolean?`、`consumable boolean?`、`revocable boolean?`、`expiresAfterDays integer?`、`metadata object?`、`status string?`、`idempotencyKey key`
- `EditAsset` 含 `name string?`、`description string?`、`imageUrl string?`、`giftable boolean?`、`transferable boolean?`、`consumable boolean?`、`revocable boolean?`、`expiresAfterDays integer?`、`metadata object?`、`status string?`、`idempotencyKey key`
- `AssetGrant` 含 `id id`、`definitionId id`、`ownerUserId id`、`quantity integer`、`remainingQuantity integer`、`sourceKind string`、`sourceId string?`、`status string`、`expiresAt string?`、`createdAt string`、`updatedAt string`、`metadata object?`
- `OwnedAsset` 含 `grant AssetGrant`、`definition AssetDefinition`
- `AssetInventory` 含 `assets OwnedAsset[]`、`nextOffset integer?`
- `UseAsset` 含 `idempotencyKey key`
- `ReleaseAsset` 含 `idempotencyKey key`、`reason string?`
- `AssetChange` 含 `grant AssetGrant`
- `TransferQuery` 含 `limit integer?`、`offset integer?`、`direction string?`
- `TipContext` 含 `kind string`、`id string`
- `SendTip` 含 `recipientUserId id`、`amount integer`、`message string?`、`context TipContext?`、`idempotencyKey key`
- `Tip` 含 `id id`、`senderUserId id`、`recipientUserId id`、`message string?`、`status string`、`createdAt string`、`amount integer`、`currencyCode string`、`platformFee integer`、`sellerNet integer`、`contextKind string?`、`contextId string?`
- `TipReceipt` 含 `tip Tip`
- `TipPage` 含 `tips Tip[]`、`nextOffset integer?`
- `GiftAsset` 含 `assetGrantId id`、`quantity integer?`
- `GiftCurrency` 含 `currencyCode string`、`amount integer`
- `SendGift` 含 `recipientUserId id`、`message string?`、`assets GiftAsset[]?`、`currencies GiftCurrency[]?`、`idempotencyKey key`
- `GiftItem` 含 `id id`、`giftId id`、`itemKind string`、`assetGrantId id?`、`assetDefinitionId id?`、`quantity integer`、`currencyCode string?`、`amount integer?`、`status string`
- `Gift` 含 `id id`、`senderUserId id`、`recipientUserId id`、`message string?`、`status string`、`createdAt string`、`items GiftItem[]?`、`updatedAt string?`
- `GiftReceipt` 含 `gift Gift`
- `GiftPage` 含 `gifts Gift[]`、`nextOffset integer?`
- `PurchasedProduct` 含 `id id`、`shopId id`、`name string`、`summary string?`、`type string`、`basePrice integer`、`billingMode string`、`currency string`、`tags string[]?`、`entitlementConfig unknown?`
- `PurchasedOffer` 含 `id id`、`shopId id`、`productId id`、`priceOverride integer?`、`currency string`、`status string`
- `VoiceParticipant` 含 `id string`、`channelId id`、`userId id`、`uid integer`、`screenUid integer`、`username string`、`displayName string?`、`avatarUrl string?`、`isBot boolean`、`isMuted boolean`、`isDeafened boolean`、`isSpeaking boolean`、`isScreenSharing boolean`、`joinedAt string`、`updatedAt string`、`clientId string?`
- `VoiceCredentials` 含 `appId string`、`channelId id`、`agoraChannelName string`、`uid integer`、`screenUid integer`、`token string?`、`screenToken string?`、`expiresAt string?`
- `VoiceState` 含 `channelId id`、`agoraChannelName string`、`participants VoiceParticipant[]`、`participantCount integer`、`emptySince string?`、`graceEndsAt string?`
- `VoiceJoin` 含 `credentials VoiceCredentials`、`participant VoiceParticipant`、`state VoiceState`、`joined boolean`
- `VoiceRenewal` 含 `credentials VoiceCredentials`、`state VoiceState`
- `VoiceLeave` 含 `participant VoiceParticipant?`、`state VoiceState`、`left boolean`
- `VoiceUpdate` 含 `participant VoiceParticipant`、`state VoiceState`
- `VoiceClient` 含 `clientId string?`
- `UpdateVoice` 含 `clientId string?`、`muted boolean?`、`deafened boolean?`、`speaking boolean?`、`screenSharing boolean?`
- `ReactionRecord` 含 `id id`、`messageId id`、`userId id`、`emoji string`、`createdAt string`
- `ReactionGroup` 含 `emoji string`、`count integer`、`userIds id[]`
- `Thread` 含 `id id`、`name string`、`channelId id`、`parentMessageId id`、`creatorId id`、`isArchived boolean`、`createdAt string`、`updatedAt string`、`messageCount integer?`
- `OpenThread` 含 `name string`、`parentMessageId id`
- `EditThread` 含 `name string?`、`isArchived boolean?`
- `Offer` 含 `id id`、`shopId id`、`productId id`、`priceOverride integer?`、`currency string`、`status string`、`originKind string`、`originServerId id?`、`sellerUserId id?`、`sellerBotUserId id?`、`allowedSurfaces string[]?`、`visibility string`、`startsAt string?`、`expiresAt string?`、`createdAt string`、`updatedAt string`
- `ActiveOffers` 含 `offers Offer[]`
- `FindOffers` 含 `keyword string?`、`limit integer?`
- `PreviewQuery` 含 `skuId id?`、`viewerUserId id?`
- `PreviewOffer` 含 `id id`、`status string`、`available boolean`、`skuRequired boolean`、`allowedSurfaces string[]?`、`sellerBotUserId id?`
- `PreviewShop` 含 `id id`、`name string`、`scopeKind string`、`logoUrl string?`
- `PreviewProduct` 含 `id id`、`name string`、`summary string?`、`imageUrl string?`、`type string`、`billingMode string`、`price integer`、`currency string`、`durationSeconds integer?`
- `PreviewAccess` 含 `resourceType string`、`resourceId string`、`capability string`、`access Access?`
- `PreviewDeliverable` 含 `id id`、`kind string`、`resourceType string`、`resourceId string`、`status string`
- `CheckoutBalance` 含 `current integer`、`afterPurchase integer`、`shortfall integer`
- `CheckoutPreview` 含 `offer PreviewOffer`、`shop PreviewShop`、`product PreviewProduct`、`entitlement PreviewAccess?`、`paidFile PurchasedFile?`、`deliverables PreviewDeliverable[]`、`viewerState string`、`primaryAction string`、`balance CheckoutBalance?`
- `Provisioning` 含 `status string`、`code string`、`provisionedAt string?`、`checkedAt string?`、`resourceType string?`、`resourceId string?`、`capability string?`
- `GrantVerification` 含 `active boolean`、`entitlement Entitlement`、`provisioning Provisioning`
- `CartProduct` 含 `id id`、`name string`、`status string`、`basePrice integer`、`type string`
- `CartSku` 含 `id id`、`specValues string[]?`、`price integer`、`stock integer`、`imageUrl string?`
- `CartLine` 含 `id id`、`productId id`、`shopId id`、`userId id`、`skuId id?`、`quantity integer`、`createdAt string`、`updatedAt string`
- `CartChange` 含 `ok boolean?`、`id id?`、`quantity integer?`、`productId id?`、`skuId id?`、`shopId id?`、`createdAt string?`、`updatedAt string?`
- `CartEntry` 含 `id id`、`productId id`、`shopId id`、`userId id`、`skuId id?`、`quantity integer`、`createdAt string`、`updatedAt string`、`product CartProduct?`、`sku CartSku?`、`imageUrl string?`、`unitPrice integer`
- `ConversationWatch` 含 `channelId id`、`active boolean`
- `ConversationSignal` 含 `channelId id`
- `WatchedProject` 含 `projectId string`、`channelId string`
- `ProjectTyping` 含 `projectId string`、`channelId string`、`name string`
- `SessionRevocation` 含 `sessionId id`、`current boolean?`
- `OperatorAccountsQuery` 含 `limit integer?`、`offset integer?`、`q string?`、`accountType string?`、`economyStatus string?`、`accessStatus string?`
- `OperatorAccount` 含 `userId id`、`username string`、`displayName string?`、`isAdmin boolean`、`isBot boolean`、`economyStatus string`、`createdAt string`、`updatedAt string`、`suspendedAt string?`
- `OperatorAccounts` 含 `items OperatorAccount[]`
- `EconomyChange` 含 `id id`、`operatorId id`、`createdAt string`、`previous string`、`status string`、`reason string`
- `EconomyHistory` 含 `userId id`、`economyStatus string`、`version string`、`entries EconomyChange[]`
- `ChangeEconomyStatus` 含 `expectedStatus string`、`expectedVersion string`、`status string`、`reason string`、`idempotencyKey key`
- `RefundQueueQuery` 含 `limit integer?`、`offset integer?`、`status string?`、`shopId id?`、`userId id?`
- `RefundCase` 含 `id id`、`entitlementId id`、`status string`、`refundAmount integer?`、`requesterId id`、`reviewerId id?`、`reason string`、`createdAt string`、`decidedAt string?`、`shopId id?`、`buyerId id`、`resourceType string`、`resourceId string`、`capability string`、`orderId id?`、`orderStatus string?`、`amount integer?`、`sellerId id?`
- `RefundQueue` 含 `items RefundCase[]`
- `RefundCaseDetail` 含 `id id`、`entitlementId id`、`status string`、`refundAmount integer?`、`requesterId id`、`reviewerId id?`、`reason string`、`createdAt string`、`decidedAt string?`、`shopId id?`、`buyerId id`、`resourceType string`、`resourceId string`、`capability string`、`orderId id?`、`orderStatus string?`、`amount integer?`、`sellerId id?`、`evidence object?`、`note string?`
- `ChannelMemberPreview` 含 `id id`、`username string`、`displayName string?`、`avatarUrl string?`、`status string?`、`lastSpokeAt string?`
- `AttachmentPreview` 含 `id id`、`filename string`、`contentType string`、`kind string`
- `ChannelMessagePreview` 含 `id id`、`content string`、`createdAt string`、`attachmentCount integer`、`attachmentPreviews AttachmentPreview[]`、`author ChannelMemberPreview?`
- `Attachment` 含 `id id`、`messageId id?`、`filename string`、`contentType string`、`size integer`、`width integer?`、`height integer?`、`kind string?`、`durationMs integer?`、`audioCodec string?`、`audioContainer string?`、`createdAt string?`
- `MentionRange` 含 `start integer`、`end integer`
- `Mention` 含 `kind string`、`targetId string`、`token string`、`label string`、`range MentionRange?`、`serverId id?`、`serverSlug string?`、`serverName string?`、`channelId id?`、`channelName string?`、`appId id?`、`appKey string?`、`appName string?`、`iconUrl string?`、`userId id?`、`username string?`、`displayName string?`、`avatarUrl string?`、`isBot boolean?`、`isPrivate boolean?`
- `CardScope` 含 `kind string`、`id id`
- `CardSnapshot` 含 `name string?`、`summary string?`、`imageUrl string?`、`shopName string?`、`deliveryPromise string?`、`price integer?`、`currency string?`、`productType string?`、`billingMode string?`、`durationSeconds integer?`、`resourceType string?`、`resourceId string?`、`capability string?`
- `CardPurchase` 含 `mode string`
- `MessageCard` 含 `kind string`、`id string?`、`version integer?`、`title string?`、`data object?`、`offerId id?`、`shopId id?`、`shopScope CardScope?`、`productId id?`、`skuId id?`、`snapshot CardSnapshot?`、`purchase CardPurchase?`
- `MessageMetadata` 含 `mentions Mention[]?`、`cards MessageCard[]?`
- `MembershipTier` 含 `id string`、`label string`、`level integer`、`capabilities string[]`
- `StatsPoint` 含 `date string`、`newUsers integer`、`messages integer`、`activeUsers integer`、`usedInviteCodes integer`
- `StatsTrends` 含 `periodDays integer`、`points StatsPoint[]`
- `PurchasedShop` 含 `id id`、`name string`、`scopeKind string?`、`serverId id?`、`ownerUserId id?`、`logoUrl string?`
- `OrderProduct` 含 `id id?`、`name string?`、`type string?`、`shopId id?`、`summary string?`、`currency string?`、`basePrice integer?`、`billingMode string?`
- `ReadScope` 含 `threadId id?`
- `MarkConversationRead` 含 `messageId id`、`threadId id?`
- `ConversationReadState` 含 `channelId id`、`threadId id?`、`throughMessageId id?`、`readAt string?`、`latestMessageId id?`、`firstUnreadId id?`、`unreadCount integer`、`hasMoreUnread boolean`
- `EditMessage` 含 `content string`
- `SendAttachment` 含 `clientId id`、`content string?`、`replyToId id?`、`threadId id?`
- `BlockedContact` 含 `userId id`、`username string`、`displayName string?`、`blockedAt string`
- `BlockedList` 含 `items BlockedContact[]`、`nextOffset integer?`
- `RentalClaimQuery` 含 `limit integer?`、`offset integer?`、`view string?`
- `ReviewRentalClaim` 含 `idempotencyKey key`、`decision string`、`expectedAmount integer`、`reason string`
- `RentalReview` 含 `claimId id`、`reviewerId id`、`decision string`、`reason string`、`paidAmount integer`、`createdAt string`
- `RentalClaim` 含 `id id`、`contractId id`、`contractNo string`、`contractStatus string`、`ownerId id`、`tenantId id`、`reporterId id?`、`violatorId id`、`violationType string`、`description string?`、`penaltyAmount integer`、`createdAt string`、`isPenaltyPaid boolean`、`resolvedAt string?`、`review RentalReview?`
- `RentalClaimList` 含 `items RentalClaim[]`、`nextOffset integer?`
- `RentalOffer` 含 `id id`、`ownerId id`、`botId id?`、`title string`、`description string?`、`skills string[]`、`availableUntil string?`、`baseDailyRate integer`、`messageFee integer`、`depositAmount integer`、`tokenFeePassthrough boolean`、`availableFrom string?`、`tags string[]`、`deviceTier string`、`osType string`、`softwareTools string[]`
- `RentalListings` 含 `items RentalOffer[]`、`nextOffset integer?`
- `RentalSearch` 含 `limit integer?`、`offset integer?`、`keyword string?`、`tags string?`、`deviceTier string?`、`osType string?`、`sortBy string?`、`minPrice integer?`、`maxPrice integer?`
- `RentalDuration` 含 `durationHours integer`
- `RentalQuote` 含 `offer RentalOffer`、`durationHours integer`、`ownerTerms string`、`platformTerms string`、`platformFeeRate integer`、`tokenPricePerThousand integer`、`firstDayFee integer`、`dueNow integer`、`quoteId string`
- `SignRental` 含 `listingId id`、`durationHours integer`、`quoteId string`、`agreedToTerms boolean`、`idempotencyKey key`
- `RentalContract` 含 `id id`、`contractNo string`、`listingId id`、`ownerId id`、`tenantId id`、`title string?`、`botId id?`、`botUserId id?`、`status string`、`effective boolean`、`startsAt string`、`expiresAt string?`、`terminatedAt string?`、`terminationReason string?`、`tenantAgreedAt string?`、`platformFeeRate integer`、`tokenFeePassthrough boolean`、`baseDailyRate integer`、`messageFee integer`、`depositAmount integer`、`totalCost integer`、`messageCount integer`、`lastBilledMessageCount integer`、`ownerTerms string?`、`platformTerms string?`
- `RentalContracts` 含 `items RentalContract[]`、`nextOffset integer?`
- `RentalContractQuery` 含 `limit integer?`、`offset integer?`、`role string?`、`status string?`
- `RentalReport` 含 `id id`、`contractId id`、`reporterId id?`、`violatorId id`、`violationType string`、`description string?`、`penaltyAmount integer`、`isPenaltyPaid boolean`、`createdAt string`、`resolvedAt string?`
- `RentalDetails` 含 `contract RentalContract`、`reports RentalReport[]`
- `RentalUsage` 含 `id id`、`contractId id`、`billingStatus string`、`reviewedAt string?`、`startedAt string`、`endedAt string?`、`durationMinutes integer`、`tokensConsumed integer`、`tokenCost integer`、`platformFee integer`、`totalCost integer`、`baseRentalCost integer`、`messageCost integer`、`usageMessageCount integer`、`pendingTokenCost integer`、`pendingPlatformFee integer`、`pendingAmount integer`
- `RentalUsagePage` 含 `items RentalUsage[]`、`nextOffset integer?`
- `ReviewRentalUsage` 含 `idempotencyKey key`、`decision string`、`expectedAmount integer`
- `FileRentalReport` 含 `violationType string`、`description string?`、`idempotencyKey key`
- `TerminateRental` 含 `reason string?`、`idempotencyKey key`
- `PasswordChange` 含 `oldPassword string`、`newPassword string`、`confirmPassword string?`
- `ExternalIdentity` 含 `id id`、`provider string`、`providerEmail string?`、`createdAt string`
- `Space` 含 `id id`、`name string`、`slug string?`、`description string?`、`isPublic boolean`、`ownerId id`、`iconUrl string?`、`bannerUrl string?`、`memberCount integer?`、`channelCount integer?`、`createdAt string?`、`updatedAt string?`
- `SpaceInput` 含 `name string`、`slug string?`、`description string?`、`isPublic boolean?`
- `SpaceInvite` 含 `inviteCode string`
- `SpacePreview` 含 `id id`、`name string`、`iconUrl string?`
- `SpaceGrant` 含 `id id`、`userId id`、`serverId id`、`role string`、`nickname string?`、`joinedAt string`
- `MySpace` 含 `server Space`、`member SpaceGrant`
- `SpaceMember` 含 `id id`、`userId id`、`role string`、`nickname string?`、`joinedAt string`、`user Person?`、`isBot boolean?`、`membershipTier string?`、`bot SpaceBot?`、`creator SpaceBotCreator?`
- `SpaceMemberUpdate` 含 `role string?`、`nickname string?`
- `SpaceAccess` 含 `server Space`、`isMember boolean`、`canManage boolean`、`canAccess boolean`、`requiresApproval boolean`、`joinRequestStatus string?`、`joinRequestId id?`
- `JoinAction` 含 `ok boolean`、`status string`、`requestId id?`
- `JoinDecision` 含 `status string`
- `JoinRecord` 含 `id id`、`userId id`、`serverId id?`、`channelId id?`、`status string`、`requestedAt string`、`reviewedAt string?`、`reviewedBy id?`
- `JoinResult` 含 `ok boolean`、`request JoinRecord`
- `SpaceChannelInput` 含 `name string`、`type string?`、`topic string?`、`isPrivate boolean?`
- `SpaceChannelOrder` 含 `id id`、`position integer`
- `SpaceChannelPositions` 含 `positions SpaceChannelOrder[]`
- `ChannelAccess` 含 `channel Channel`、`isServerMember boolean`、`isChannelMember boolean`、`canManage boolean`、`canAccess boolean`、`requiresApproval boolean`、`joinRequestStatus string?`、`joinRequestId id?`
- `ChannelResult` 含 `ok boolean`、`channel Channel`
- `ChannelMemberChange` 含 `ok boolean`、`status string?`、`requestId id?`
- `CreatedSpace` 含 `id id`、`name string`、`slug string?`、`description string?`、`isPublic boolean`、`ownerId id`、`iconUrl string?`、`bannerUrl string?`、`memberCount integer?`、`channelCount integer?`、`createdAt string?`、`updatedAt string?`、`inviteCode string`
- `SpaceInputUpdate` 含 `name string?`、`slug string?`、`description string?`、`isPublic boolean?`
- `SpaceChannelInputUpdate` 含 `name string?`、`type string?`、`topic string?`、`isPrivate boolean?`
- `SupportTicketInput` 含 `message string`、`productId id?`、`images string[]?`
- `SupportTicket` 含 `ok boolean`、`channelId id`、`channelName string`、`ownerUserId id`、`botUserId id?`、`botStatus string?`、`botReady boolean`
- `SupportSettings` 含 `supportBotUserId id?`
- `SupportAssignment` 含 `id id`、`serverId id`、`settings SupportSettings`
- `SupportBotInput` 含 `botUserId id?`
- `MembershipInvite` 含 `id id`、`code string`、`createdBy id`、`usedBy id?`、`note string?`、`isActive boolean`、`usedAt string?`、`createdAt string`、`usedByUser Person?`
- `IssueInvites` 含 `count integer?`、`note string?`
- `CampaignTask` 含 `key string`、`title string`、`description string`、`reward integer`、`type string`、`completed boolean`、`claimable boolean`、`claimedCount integer`、`progress integer`、`target integer`、`cycleKey string`
- `TaskSummary` 含 `totalTasks integer`、`claimableTasks integer`、`completedTasks integer`
- `TaskWallet` 含 `id id`、`userId id`、`balance integer`、`frozenAmount integer`、`updatedAt string?`、`createdAt string?`
- `TaskCenter` 含 `wallet TaskWallet`、`summary TaskSummary`、`tasks CampaignTask[]`
- `TaskClaimResult` 含 `success boolean`、`taskKey string`、`reward integer`
- `ReferralTotals` 含 `rewardPerUser integer`、`rewardForInviter integer`、`rewardForInvitee integer`、`successfulInvites integer`、`totalInviteRewards integer`、`campaignText string`
- `CampaignReward` 含 `id id`、`userId id`、`rewardKey string`、`referenceId string?`、`referenceKey string`、`amount integer`、`note string?`、`metadata object?`、`isRepeatable boolean`、`createdAt string`
- `AvatarUpload` 含 `kind string?`
- `Avatar` 含 `avatarUrl string`
- `OAuthAppInput` 含 `name string`、`description string?`、`redirectUris string[]`、`homepageUrl string?`、`logoUrl string?`、`publicClient boolean?`
- `OAuthUpdate` 含 `name string?`、`description string?`、`redirectUris string[]?`、`homepageUrl string?`、`logoUrl string?`、`publicClient boolean?`
- `OAuthApp` 含 `id id`、`clientId string`、`name string`、`description string?`、`redirectUris string[]`、`homepageUrl string?`、`logoUrl string?`、`publicClient boolean`、`isActive boolean?`、`createdAt string`
- `OAuthRegistration` 含 `id id`、`clientId string`、`name string`、`description string?`、`redirectUris string[]`、`homepageUrl string?`、`logoUrl string?`、`publicClient boolean`、`isActive boolean?`、`createdAt string`、`clientSecret string?`
- `OAuthNewSecret` 含 `clientSecret string`
- `OAuthAuthorizationQuery` 含 `response_type string`、`client_id string`、`redirect_uri string`、`scope string?`、`state string?`、`code_challenge string?`、`code_challenge_method string?`
- `OAuthApproval` 含 `clientId string`、`redirectUri string`、`scope string`、`state string?`、`codeChallenge string?`、`codeChallengeMethod string?`
- `OAuthConsent` 含 `appId id`、`appName string`、`appLogoUrl string?`、`scope string`、`createdAt string`
- `OAuthPrompt` 含 `appId id`、`appName string`、`appLogoUrl string?`、`scope string`、`publicClient boolean`、`redirectUri string`、`homepageUrl string?`、`state string?`
- `OAuthRedirect` 含 `redirectUrl string`
- `OAuthRevocation` 含 `appId id`
- `BotProfile` 含 `id id`、`username string`、`displayName string?`、`status string`、`isBot boolean`、`avatarUrl string?`
- `BotAccess` 含 `botMode string`、`allowedServerIds id[]`、`description string?`、`botTag string?`
- `OwnedBot` 含 `id id`、`userId id`、`ownerId id`、`name string?`、`kernelType string`、`status string`、`lastHeartbeat string?`、`totalOnlineSeconds integer`、`createdAt string`、`updatedAt string`、`botUser BotProfile?`、`config BotAccess`、`enabled boolean`
- `BotUpdate` 含 `name string?`、`description string?`、`botMode botMode?`、`allowedServerIds id[]?`、`enabled boolean?`、`avatarUrl nullableString?`
- `BotCreate` 含 `name string`、`description string?`、`botMode botMode?`、`allowedServerIds id[]?`、`username string`、`kernelType string?`、`avatarUrl nullableString?`、`config object?`
- `InstallBots` 含 `botIds id[]`
- `InstallFailure` 含 `botId id`、`error string`
- `BotInstallation` 含 `added id[]`、`failed InstallFailure[]`
- `EntitlementPeriod` 含 `orderId id`、`entitlementId id`、`kind string`、`orderNo string`、`status string`、`paidAt string`、`paidAmount integer`、`startsAt string?`、`expiresAt string?`、`refundedAmount integer`
- `ChangeAccountAccess` 含 `expectedStatus string`、`expectedVersion string`、`status string`、`reason string`、`idempotencyKey key`
- `AccountAccessEvent` 含 `id id`、`operatorId id`、`createdAt string`、`previous string`、`status string`、`reason string`
- `AccountAccessHistory` 含 `userId id`、`status string`、`suspendedAt string?`、`version string`、`entries AccountAccessEvent[]`
- `FeedPreferencesUpdate` 含 `includeKinds string[]?`、`pushEnabled boolean?`、`digestMode string?`
- `FeedPreferences` 含 `id string`、`userId id`、`isDefault boolean`、`createdAt string`、`updatedAt string`、`includeKinds string[]`、`pushEnabled boolean`、`digestMode string`
- `FeedSubscriptionUpdate` 含 `includeKinds string[]?`、`pushEnabled boolean?`、`digestMode string?`、`status string?`、`excludeMimeTypes string[]?`、`minAttachmentSize integer?`、`maxAttachmentSize integer?`、`lastReadAt string?`、`resetRules boolean?`
- `FeedChannel` 含 `id id`、`serverId id`、`name string`、`type string`、`isPrivate boolean?`、`lastMessageAt string?`
- `FeedSpace` 含 `id id`、`name string`、`slug string?`、`iconUrl string?`
- `FeedSubscription` 含 `id string`、`userId id`、`isDefault boolean`、`createdAt string`、`updatedAt string`、`includeKinds string[]`、`pushEnabled boolean`、`digestMode string`、`channelId id`、`serverId id`、`status string`、`excludeMimeTypes string[]`、`minAttachmentSize integer?`、`maxAttachmentSize integer?`、`lastReadAt string?`、`isCustomRule boolean`、`channel FeedChannel?`、`server FeedSpace?`
- `FeedSubscriptionQuery` 含 `serverId id?`
- `FeedSubscriptionPaused` 含 `ok boolean`
- `FeedState` 含 `state string`、`lastPosition object?`、`updatedAt string`
- `FeedEvent` 含 `id id`、`feedItemId id`、`state string`、`lastPosition object?`、`updatedAt string`
- `FeedEventInput` 含 `state string`、`lastPosition object?`
- `FeedReadScope` 含 `feedItemId id?`、`channelId id?`、`serverId id?`、`all boolean?`
- `FeedReadCount` 含 `updated integer`
- `FeedQuery` 含 `channelId id?`、`serverId id?`、`sort string?`、`limit integer?`、`cursor string?`、`kinds string?`、`unreadOnly boolean?`
- `FeedCounters` 含 `likeCount integer`、`viewerLiked boolean`、`commentCount integer`、`viewerSaved boolean`
- `FeedCardAction` 含 `mode string`、`path string?`
- `FeedCard` 含 `id string?`、`kind string`、`appKey string?`、`title string?`、`description string?`、`label string?`、`action FeedCardAction?`
- `FeedItem` 含 `id id`、`messageId id`、`channelId id`、`serverId id`、`authorId id`、`title string`、`summary string?`、`contentKinds string[]`、`primaryAttachmentId id?`、`primaryAttachmentContentType string?`、`primaryAttachmentSize integer?`、`primaryAttachmentDurationMs integer?`、`attachmentIds id[]`、`cardRefs FeedCard[]`、`score integer`、`publishedAt string`、`createdAt string`、`updatedAt string`、`readState string`、`event FeedState?`、`channel FeedChannel`、`server FeedSpace`、`author Person`、`interactions FeedCounters`
- `FeedPage` 含 `items FeedItem[]`、`hasMore boolean`、`nextCursor string?`
- `ProjectInvitation` 含 `id id`、`projectId string`、`projectName string?`、`ownerId id`、`userId id`、`role string`、`status string`、`createdAt string`、`expiresAt string`、`respondedAt string?`、`revokedAt string?`
- `ProjectInvitationPage` 含 `available boolean`、`items ProjectInvitation[]`、`nextOffset integer?`
- `ProjectInvitationQuery` 含 `limit integer?`、`offset integer?`、`direction string?`、`projectId string?`
- `InviteToProject` 含 `projectId string`、`userId id`、`clientId id`
- `ProjectInvitationDecision` 含 `action string`
- `DiscoveryQuery` 含 `q string?`、`type string?`、`limit integer?`、`offset integer?`
- `DiscoverySpace` 含 `id id`、`name string`、`slug string?`、`iconUrl string?`
- `DiscoveryListing` 含 `id id`、`title string`、`description string?`、`deviceTier string`、`osType string`、`baseDailyRate integer`、`messageFee integer`、`depositAmount integer`、`tags string[]`
- `DiscoveryMetadata` 含 `id id?`、`name string?`、`slug string?`、`iconUrl string?`、`bannerUrl string?`、`description string?`、`memberCount integer?`、`isPublic boolean?`、`createdAt string?`、`type string?`、`topic string?`、`server DiscoverySpace?`、`lastMessage object?`、`listing DiscoveryListing?`、`heatScore integer?`
- `DiscoveryItem` 含 `id id`、`type string`、`heatScore integer`、`data DiscoveryMetadata`
- `DirectoryPage` 含 `items DiscoveryItem[]`、`total integer`、`hasMore boolean`
- `MarketSearch` 含 `q string?`、`limit integer?`
- `MarketFilter` 含 `q string?`、`limit integer?`、`scope string?`、`tag string?`、`offset integer?`
- `MarketShop` 含 `id id`、`name string`、`description string?`、`scopeKind string`、`logoUrl string?`、`bannerUrl string?`、`server DiscoverySpace?`、`owner Person?`、`productCount integer?`
- `MarketImage` 含 `id id`、`productId id`、`type string`、`url string?`、`thumbnailUrl string?`、`position integer`、`createdAt string`
- `MarketLinks` 含 `product string`、`shop string?`、`server string?`、`providerProfile string?`
- `MarketProduct` 含 `id id`、`name string`、`summary string?`、`description string?`、`type string`、`billingMode string`、`price integer`、`basePrice integer`、`defaultOfferId id`、`currency string`、`tags string[]`、`entitlementConfig unknown?`、`globalPublic boolean`、`salesCount integer`、`ratingCount integer`、`avgRating integer`、`imageUrl string?`、`media MarketImage[]`、`shop MarketShop`、`links MarketLinks`
- `MarketCategory` 含 `tag string`、`title string`、`productCount integer`、`salesCount integer`、`ratingCount integer`、`avgRating integer`、`score integer`、`href string`
- `MarketCriteria` 含 `q string?`、`tags string[]?`、`scope string?`
- `MarketProducts` 含 `products MarketProduct[]`、`total integer`、`hasMore boolean`、`filters MarketCriteria`
- `MarketCategories` 含 `categories MarketCategory[]`、`total integer`、`filters MarketCriteria`
- `MarketBot` 含 `id id`、`title string`、`description string?`、`skills string[]?`、`tags string[]?`、`deviceTier string`、`osType string`、`baseDailyRate integer`、`messageFee integer`、`depositAmount integer`、`rentalCount integer`、`viewCount integer`、`totalOnlineSeconds integer`、`bot Person`、`owner Person`
- `MarketTotals` 含 `bots integer`、`products integer`、`shops integer`、`communities integer`
- `Marketplace` 含 `bots MarketBot[]`、`products MarketProduct[]`、`shops MarketShop[]`、`communities DiscoveryMetadata[]`、`totals MarketTotals`
- `OrderReviewQuery` 含 `limit integer?`、`offset integer?`、`orderId id?`
- `OrderReviewRow` 含 `orderId id`、`shopId id`、`buyerId id`、`status string`、`totalAmount integer`、`paidAt string?`、`issue string`
- `OrderReviewPage` 含 `items OrderReviewRow[]`、`nextOffset integer?`
- `SpaceBotCreator` 含 `uid id`、`nickname string`、`username string`、`avatarUrl string?`
- `SpaceBot` 含 `id id`、`ownerId id`
- `BotCredentialStatus` 含 `active boolean`、`issuedAt string?`、`expiresAt string?`
- `BotCredential` 含 `token string`、`expiresAt string`
- `MessageSearchQuery` 含 `q string`、`serverId id?`、`channelId id?`、`authorId id?`、`hasAttachment boolean?`、`limit integer?`、`offset integer?`
- `MessagePage` 含 `messages Message[]`、`nextOffset integer?`
- `RentalHardware` 含 `model string?`、`cpu string?`、`ram string?`、`storage string?`、`gpu string?`
- `CreateRentalListing` 含 `botId id?`、`title string`、`description string?`、`skills string[]?`、`guidelines string?`、`deviceTier string?`、`osType string?`、`deviceInfo RentalHardware?`、`softwareTools string[]?`、`tokenFeePassthrough boolean?`、`depositAmount integer?`、`baseDailyRate integer`、`messageFee integer`、`listingStatus string?`、`availableFrom string?`、`availableUntil nullableString?`、`tags string[]?`
- `UpdateRentalListing` 含 `botId nullableString?`、`title string?`、`description string?`、`skills string[]?`、`guidelines string?`、`deviceTier string?`、`osType string?`、`deviceInfo RentalHardware?`、`softwareTools string[]?`、`tokenFeePassthrough boolean?`、`depositAmount integer?`、`baseDailyRate integer?`、`messageFee integer?`、`listingStatus string?`、`availableFrom nullableString?`、`availableUntil nullableString?`、`tags string[]?`
- `OwnedRentalListing` 含 `id id`、`botId id?`、`title string`、`description string?`、`skills string[]`、`guidelines string?`、`deviceTier string`、`osType string`、`deviceInfo RentalHardware`、`softwareTools string[]`、`tokenFeePassthrough boolean`、`depositAmount integer`、`baseDailyRate integer`、`messageFee integer`、`listingStatus string`、`availableFrom string?`、`availableUntil string?`、`tags string[]`、`isRented boolean`
- `OwnedRentalListings` 含 `items OwnedRentalListing[]`、`nextOffset integer?`
- `OutgoingMetadata` 含 `cards OfferCardInput[]`
- `OfferCardInput` 含 `kind string`、`offerId id`、`skuId id?`
- `BuyMessageCard` 含 `idempotencyKey key`、`skuId id?`、`expectedFileId id?`、`autoRenew boolean?`、`expectedAmount integer`
- `RefundProgress` 含 `id id`、`entitlementId id`、`status string`、`refundAmount integer?`、`createdAt string?`、`decidedAt string?`
- `RefundProgressPage` 含 `items RefundProgress[]`、`nextOffset integer?`
- `CardChoice` 含 `kind string`、`offerId id`、`productId id`、`shopId id`、`shopScope CardScope`、`skuId id?`、`snapshot CardSnapshot`、`purchase CardPurchase`
- `CardChoices` 含 `items CardChoice[]`、`nextOffset integer?`
- `CardQuery` 含 `channelId id`、`keyword string?`、`limit integer?`、`offset integer?`
- `BotPolicyConfig` 含 `replyToUsers id[]?`、`keywords string[]?`、`replyToBots boolean?`、`botWhitelist id[]?`、`botBlacklist id[]?`、`smartReply boolean?`
- `BotVoicePolicy` 含 `listen boolean?`、`autoJoin boolean?`、`consumeAudio boolean?`、`consumeScreenShare boolean?`、`screenshotIntervalSeconds integer?`
- `BotPolicyPatch` 含 `serverId id`、`channelId id?`、`listen boolean?`、`reply boolean?`、`mentionOnly boolean?`、`config BotPolicyConfig?`、`voice BotVoicePolicy?`
- `BotPolicy` 含 `id id?`、`serverId id`、`channelId id?`、`listen boolean?`、`reply boolean?`、`mentionOnly boolean?`、`config BotPolicyConfig?`、`voice BotVoicePolicy?`
- `BotPolicyChanges` 含 `policies BotPolicyPatch[]`
- `BotPolicyQuery` 含 `serverId id?`
- `BotChatRental` 含 `contractId id`、`baseDailyRate integer`、`messageFee integer`、`totalCost integer`、`messageCount integer`
- `BotChatAccess` 含 `canChat boolean`、`reason string?`、`role string?`、`rental BotChatRental?`
- `TransactionPage` 含 `items Transaction[]`、`total integer`、`nextOffset integer?`
- `CreateReview` 含 `productId id`、`rating integer`、`content string?`、`images string[]?`、`isAnonymous boolean?`
- `ReviewReply` 含 `reply string`
- `ProductReview` 含 `id id`、`productId id`、`rating integer`、`content string?`、`images string[]?`、`isAnonymous boolean`、`authorName string?`、`reply string?`、`repliedAt string?`、`createdAt string`、`updatedAt string`
- `ProductReviewPage` 含 `items ProductReview[]`、`nextOffset integer?`
- `TransactionDisplay` 含 `title string`、`subtitle string?`
- `TransactionParty` 含 `userId id`、`username string?`、`displayName string?`、`avatarUrl string?`
- `TransactionOrder` 含 `id id`、`entitlementId id?`、`orderNo string`、`status string`、`totalAmount integer`、`currency string`、`productName string?`、`shop TransactionShop?`
- `TransactionShop` 含 `id id`、`name string?`、`scopeKind string?`、`ownerUserId id?`、`serverId id?`、`serverSlug string?`
- `ShopFileUpload` 含 `idempotencyKey string`
- `ShopFile` 含 `id id`、`name string`、`size integer`、`createdAt string`
- `ShopFilePage` 含 `items ShopFile[]`、`nextOffset integer?`
- `ShopFileQuery` 含 `limit integer?`、`offset integer?`、`purpose string?`
- `ShopImage` 含 `id id`、`name string`、`size integer`、`createdAt string`、`url string`
- `ContactSearch` 含 `q string`
