# 账号邮箱与交易回执

## 账号与验证

- 使用 `GET /api/v1/business/mailbox` 读取自己的邮箱和验证状态。接口与 [SDK 契约](account-business.md) 一致。公开资料、平台会话、运营汇总不会返回收件地址。
- 向 `POST /api/v1/business/mailbox/verification` 提交空对象或 locale。验证码只发到当前账号地址。向 `POST /api/v1/business/mailbox/verify` 提交六位 code。验证码有效期十分钟，发送间隔一分钟，最多五次错误尝试。登录和账号确认使用不同用途的验证码。
- 完整服务的 `POST /api/auth/email/start` 与 `POST /api/auth/email/verify` 沿用登录流程。登录时验证成功也会确认当前邮箱。`/api/v1/session` 返回 emailVerified。更换地址会撤销旧验证和回执授权。
- 密码重置使用 `POST /api/auth/password-reset/start` 和 `POST /api/auth/password-reset/complete`。第一步传 email，可带 locale。响应固定为确认和 1800 秒有效期。第二步传邮件链接中的 token、newPassword 和 confirmPassword。SDK 对应 startPasswordReset、completePasswordReset，Python 使用 start_password_reset、complete_password_reset。每个账号只有最近一次申请有效，消费链接时更新密码、撤销会话并写审计。生产环境设置 HTTPS 的 PASSWORD_RESET_URL。只允许服务端配置重置链接目的地。

## 交易邮件

已验证用户可以使用 `PUT /api/v1/business/mailbox/preferences` 设置布尔值 receiptEmail，默认关闭。授权之后的订单、会员钱包扣款、支付入账、退款和结算按流水排队。邮件内容包括时间、流水号、金额和单位。用户备注、余额及支付密钥都不会发送。积分明细单独查询。

- 本人使用 `GET /api/v1/business/wallet/receipts/:transactionId` 查询流水回执和投递状态。none 表示该笔流水未排队。已发送的回执不会再次排队。
- 商业调度器每 30 秒检查队列，单次最多处理 32 项。投递租约为 120 秒，失败按 1、2、4、8 分钟退避，第五次失败转为 failed。补发可向同一路径的 `/retry` 提交空 JSON 对象。只有原授权仍有效时才能投递。退订再订阅不会恢复旧队列。
- 运营接口 `GET /api/v1/business/admin/wallet/receipts` 按状态聚合。排查时检查授权、服务配置、失败计数和最早排队时间。队列采用至少一次投递。提供商接受邮件后、确认写回前的进程中断可能导致重发。Resend 使用稳定幂等键，SMTP 使用稳定 Message-ID，钱包不因此再次记账。

## 部署与升级

先运行 0172、0173 迁移，所有 API 与调度器使用同一个 PostgreSQL 和 SHADOW_EMAIL_SECRET，未配置时沿用 JWT_SECRET。旧缓存里的验证码和重置链接需要重新申请。历史账号不自动标记已验证。保留已有密码登录和会话。

账号容器使用部署目录中独立管理的 oauth.env，完整服务与独立 scheduler 使用各自进程环境。发信可选 RESEND_API_KEY 加 RESEND_FROM，或 SMTP_HOST、SMTP_PORT、SMTP_SECURE、SMTP_FROM，按需配对提供 SMTP_USER 和 SMTP_PASSWORD。远程 SMTP 要求 TLS。EMAIL_OTP_WEBHOOK_URL 只能承接完整服务原有的登录、密码重置邮件，不承接交易回执。不要将服务密钥写入浏览器配置或仓库。

本机验证使用一次性收信服务和隔离数据库，见 [接口测试](../../apps/server/__tests__/mailbox.integration.test.ts)。密码重置和验证接口不会把验证码、重置令牌作为调试字段返回。
