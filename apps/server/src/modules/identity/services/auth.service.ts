import { apiError } from '../../../lib/api-error'
import { randomBytes, randomUUID } from 'node:crypto'
import { compare } from 'bcryptjs'
import { sendMail, envValue } from '../../../infrastructure/mail'
import type { MailboxService } from './mailbox.service'
import type { AgentDao } from '../../agents/data/agent.dao'
import type { InviteCodeDao } from '../../social/data/invite-code.dao'
import type { PasswordChangeLogDao } from '../data/password-change-log.dao'
import type { UserDao, ProvisionUser } from '../data/user.dao'
import type { UserSessionDao, UserSessionDevice } from '../data/user-session.dao'
import type { SafeHttpClient } from '../../../infrastructure/safe-http-client'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import { verifyToken } from '../../../lib/jwt'
import { logger } from '../../../infrastructure/logger'
import type { PasswordRecovery } from './password-recovery'
import type {
  ChangePasswordInput,
  EmailLoginStartInput,
  EmailLoginVerifyInput,
  LoginInput,
  PasswordResetCompleteInput,
  PasswordResetStartInput,
  RegisterInput,
} from '../validation/auth.schema'
import { AccountCredentials, hashToken, normalizeEmail } from './account-credentials'
import type { MediaService } from '../../storage/services/media.service'
import type { MembershipService } from '../../membership/services/membership.service'
import type { ServerService } from '../../community/services/server.service'
import type { TaskCenterService } from '../../agents/services/task-center.service'

const PASSWORD_RESET_TTL_SECONDS = 30 * 60
export type AuthDeviceInfo = UserSessionDevice

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function authEmailLayout(input: {
  title: string
  intro: string
  actionHtml: string
  note: string
  footer: string
}) {
  return `<!doctype html>
<html>
  <body style="margin:0;background:#f6f8fb;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#111827;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;border-collapse:collapse;background:#ffffff;border:1px solid #e5edf4;border-radius:28px;overflow:hidden;">
            <tr>
              <td style="padding:34px 34px 26px;">
                <div style="font-size:13px;font-weight:800;letter-spacing:.18em;text-transform:uppercase;color:#00a6b3;">Shadow</div>
                <h1 style="margin:18px 0 10px;font-size:28px;line-height:1.2;color:#0f172a;">${input.title}</h1>
                <p style="margin:0;color:#526176;font-size:16px;line-height:1.65;">${input.intro}</p>
                <div style="padding:28px 0 22px;">${input.actionHtml}</div>
                <p style="margin:0;color:#526176;font-size:14px;line-height:1.6;">${input.note}</p>
              </td>
            </tr>
            <tr>
              <td style="border-top:1px solid #e5edf4;padding:18px 34px;color:#7b8798;font-size:12px;line-height:1.6;background:#fbfdff;">${input.footer}</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`
}

function emailOtpContent(code: string, locale?: string) {
  const isZh = locale?.toLowerCase().startsWith('zh')
  if (isZh) {
    return {
      subject: '虾豆登录验证码',
      text: `您的虾豆登录验证码是 ${code}，10 分钟内有效。若非您本人操作，请忽略此邮件。`,
      html: authEmailLayout({
        title: '登录虾豆',
        intro: '输入下面的一次性验证码即可继续登录。未注册邮箱会自动创建账号。',
        actionHtml: `<div style="display:inline-block;border-radius:20px;background:#f1fbfc;border:1px solid #c5f4f7;padding:18px 26px;font-size:34px;font-weight:900;letter-spacing:.24em;color:#009aa8;">${code}</div>`,
        note: '验证码 10 分钟内有效。若非您本人操作，请忽略此邮件。',
        footer: '这封邮件由虾豆账号安全系统发送，请勿回复。',
      }),
    }
  }
  return {
    subject: 'Your Shadow login code',
    text: `Your Shadow login code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
    html: authEmailLayout({
      title: 'Sign in to Shadow',
      intro: 'Enter this one-time code to continue. New email addresses are created automatically.',
      actionHtml: `<div style="display:inline-block;border-radius:20px;background:#f1fbfc;border:1px solid #c5f4f7;padding:18px 26px;font-size:34px;font-weight:900;letter-spacing:.24em;color:#009aa8;">${code}</div>`,
      note: 'This code expires in 10 minutes. If you did not request it, ignore this email.',
      footer: 'This email was sent by Shadow account security. Please do not reply.',
    }),
  }
}

function passwordResetContent(resetUrl: string, locale?: string) {
  const safeUrl = escapeHtml(resetUrl)
  const isZh = locale?.toLowerCase().startsWith('zh')
  if (isZh) {
    return {
      subject: '重设您的虾豆密码',
      text: `请打开以下链接重设您的虾豆密码：${resetUrl}。链接 30 分钟内有效，且只能使用一次。若非您本人操作，请忽略此邮件。`,
      html: authEmailLayout({
        title: '重设密码',
        intro: '点击按钮打开安全页面，输入新的密码完成重设。',
        actionHtml: `<a href="${safeUrl}" style="display:inline-block;border-radius:999px;background:#00d9e6;color:#071014;text-decoration:none;font-size:16px;font-weight:900;padding:15px 24px;">重设密码</a>`,
        note: `链接 30 分钟内有效，且只能使用一次。按钮无法打开时，请复制此链接：<br><span style="word-break:break-all;color:#009aa8;">${safeUrl}</span>`,
        footer: '如果您没有请求重设密码，可以安全忽略此邮件；您的密码不会被更改。',
      }),
    }
  }
  return {
    subject: 'Reset your Shadow password',
    text: `Open this link to reset your Shadow password: ${resetUrl}. The link expires in 30 minutes and can only be used once. If you did not request this, ignore this email.`,
    html: authEmailLayout({
      title: 'Reset your password',
      intro: 'Open the secure page below and enter a new password to finish the reset.',
      actionHtml: `<a href="${safeUrl}" style="display:inline-block;border-radius:999px;background:#00d9e6;color:#071014;text-decoration:none;font-size:16px;font-weight:900;padding:15px 24px;">Reset password</a>`,
      note: `This link expires in 30 minutes and can only be used once. If the button does not open, copy this link:<br><span style="word-break:break-all;color:#009aa8;">${safeUrl}</span>`,
      footer:
        'If you did not request a password reset, you can ignore this email. Your password will not change.',
    }),
  }
}

export class AuthService {
  constructor(
    private deps: {
      userDao: UserDao
      inviteCodeDao: InviteCodeDao
      agentDao: AgentDao
      taskCenterService: TaskCenterService
      passwordChangeLogDao: PasswordChangeLogDao
      membershipService: MembershipService
      mediaService?: Pick<MediaService, 'resolveMediaUrl'> &
        Partial<Pick<MediaService, 'resolveAvatarUrl'>>
      serverService?: Pick<ServerService, 'ensurePersonalServerForUser'>
      safeHttpClient: SafeHttpClient
      passwordRecovery: Pick<PasswordRecovery, 'issue' | 'discard' | 'reset' | 'change'>
      mailboxService: Pick<MailboxService, 'issue' | 'consume' | 'recordLogin'>
      userSessionDao: UserSessionDao
      accountCredentials?: AccountCredentials
    },
  ) {}

  private get credentials() {
    return this.deps.accountCredentials ?? new AccountCredentials(this.deps)
  }

  async registerAccount(input: RegisterInput) {
    const { inviteCodeDao, taskCenterService } = this.deps
    const value = input.inviteCode?.trim().toUpperCase()
    const code = value ? await inviteCodeDao.findAvailable(value) : null
    if (value && !code) {
      throw Object.assign(new Error('Invalid or already used invite code'), { status: 400 })
    }

    return this.credentials.registerUser(input, async (user, tx) => {
      if (code && !(await inviteCodeDao.markUsed(code.id, user.id, tx)))
        throw apiError('INVALID_INVITE_CODE')
      await this.provision(user, tx)
      if (code) await taskCenterService.grantInviteRewards(code.createdBy, user.id, code.id, tx)
    })
  }

  async register(input: RegisterInput, device?: AuthDeviceInfo) {
    const user = await this.registerAccount(input)
    const tokens = await this.credentials.createSessionTokens(user, device)

    return {
      user: await this.serializeUser(user),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    }
  }

  authenticate(input: LoginInput) {
    return this.credentials.verifyPassword(input)
  }

  async login(input: LoginInput, device?: AuthDeviceInfo) {
    const user = await this.authenticate(input)
    const tokens = await this.credentials.createSessionTokens(user, device)

    return {
      user: await this.serializeUser(user),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    }
  }

  async startEmailLogin(input: EmailLoginStartInput) {
    const email = normalizeEmail(input.email)
    return this.deps.mailboxService.issue('login', email, (code) =>
      this.deliverEmailOtp(email, code, input.locale),
    )
  }

  async verifyEmailLogin(input: EmailLoginVerifyInput, device?: AuthDeviceInfo) {
    const email = normalizeEmail(input.email)
    await this.deps.mailboxService.consume('login', email, input.code.trim())
    const user = await this.findOrCreateEmailUser(email, input.displayName)
    await this.deps.mailboxService.recordLogin(user.id, email)

    const tokens = await this.credentials.createSessionTokens(user, device)
    return {
      user: await this.serializeUser(user),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    }
  }

  async startPasswordReset(input: PasswordResetStartInput) {
    const email = normalizeEmail(input.email)
    const user = await this.deps.userDao.findByEmail(email)

    if (!user || user.isBot || user.suspendedAt) {
      return { ok: true, expiresIn: PASSWORD_RESET_TTL_SECONDS }
    }

    const token = randomBytes(32).toString('base64url')
    const tokenHash = hashToken(token)
    await this.deps.passwordRecovery.issue(
      user,
      tokenHash,
      new Date(Date.now() + PASSWORD_RESET_TTL_SECONDS * 1000),
    )

    try {
      await this.deliverPasswordResetEmail(email, this.buildPasswordResetUrl(token), input.locale)
    } catch (err) {
      await this.deps.passwordRecovery.discard(tokenHash)
      logger.warn('Password reset email delivery failed')
      return { ok: true, expiresIn: PASSWORD_RESET_TTL_SECONDS }
    }

    return {
      ok: true,
      expiresIn: PASSWORD_RESET_TTL_SECONDS,
    }
  }

  async completePasswordReset(
    input: PasswordResetCompleteInput,
    meta?: { ipAddress?: string; userAgent?: string },
  ) {
    return this.deps.passwordRecovery.reset(hashToken(input.token.trim()), input.newPassword, meta)
  }

  async refresh(refreshToken: string, device?: AuthDeviceInfo) {
    const { userDao } = this.deps

    try {
      const payload = verifyToken(refreshToken, 'refresh')
      const user = await userDao.findById(payload.userId)
      if (!user) {
        throw Object.assign(new Error('User not found'), { status: 401 })
      }

      // A refresh can rotate one live device, never mint an untracked one.
      if (!payload.sessionId || user.isBot || user.suspendedAt)
        throw apiError('REFRESH_TOKEN_INVALID', 401)
      const tokens = await this.credentials.createSessionTokens(
        user,
        device,
        payload.sessionId,
        hashToken(refreshToken),
      )

      return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken }
    } catch {
      throw Object.assign(new Error('Invalid refresh token'), {
        status: 401,
        code: 'REFRESH_TOKEN_INVALID',
      })
    }
  }

  async getMe(userId: string) {
    const { userDao, agentDao } = this.deps

    const user = await userDao.findById(userId)
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 })
    }

    // For bot users, look up and include the botId
    let botId: string | undefined
    if (user.isBot) {
      const agent = await agentDao.findByUserId(userId)
      if (agent) {
        botId = agent.id
      }
    }

    return {
      id: user.id,
      email: user.email,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: resolveAvatarUrl(this.deps.mediaService, user.avatarUrl),
      status: user.status,
      isBot: user.isBot,
      membership: await this.deps.membershipService.getMembership(user.id),
      ...(botId ? { botId } : {}),
    }
  }

  async listSessions(userId: string, currentSessionId?: string) {
    const sessions = await this.deps.userSessionDao.listByUserId(userId)
    return sessions.map((session) => ({
      id: session.id,
      deviceName: session.deviceName,
      userAgent: session.userAgent,
      ipAddress: session.ipAddress,
      lastSeenAt: session.lastSeenAt,
      createdAt: session.createdAt,
      revokedAt: session.revokedAt,
      current: currentSessionId === session.id,
    }))
  }

  async revokeSession(userId: string, sessionId: string) {
    const session = await this.deps.userSessionDao.revoke(sessionId, userId)
    if (!session) {
      throw Object.assign(new Error('Session not found'), { status: 404 })
    }
    return session
  }

  async updateProfile(userId: string, input: { displayName?: string; avatarUrl?: string | null }) {
    const updated = await this.deps.userDao.updateProfile(userId, input)
    if (!updated) throw apiError('USER_NOT_FOUND', 404)
    return this.serializeUser(updated)
  }

  async changePassword(
    userId: string,
    input: ChangePasswordInput,
    meta: { sessionId: string; ipAddress?: string; userAgent?: string },
  ) {
    const user = await this.deps.userDao.findById(userId)
    if (!user || user.isBot || user.suspendedAt) throw apiError('USER_NOT_FOUND', 404)
    if (!(await compare(input.oldPassword, user.passwordHash))) {
      await this.deps.passwordChangeLogDao.create({
        userId,
        ipAddress: meta.ipAddress?.slice(0, 45),
        userAgent: meta.userAgent?.slice(0, 512),
        success: false,
        failureReason: 'Invalid old password',
      })
      throw apiError('CURRENT_PASSWORD_INVALID')
    }
    return this.deps.passwordRecovery.change(user, input.newPassword, meta)
  }

  private async serializeUser(user: {
    id: string
    email: string
    username: string
    displayName: string | null
    avatarUrl: string | null
  }) {
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: resolveAvatarUrl(this.deps.mediaService, user.avatarUrl),
      membership: await this.deps.membershipService.getMembership(user.id),
    }
  }

  readonly provision: ProvisionUser = async (user, tx) => {
    await this.deps.taskCenterService.grantWelcomeReward(user.id, tx)
    await this.deps.serverService?.ensurePersonalServerForUser(user, tx)
  }

  private async findOrCreateEmailUser(email: string, displayName?: string) {
    const existing = await this.deps.userDao.findByEmail(email)
    if (existing?.isBot || existing?.suspendedAt) throw apiError('INVALID_CREDENTIALS', 401)
    if (existing) return existing
    return this.credentials.registerUser(
      { email, displayName, password: randomUUID() },
      this.provision,
    )
  }

  private buildPasswordResetUrl(token: string) {
    const explicit = envValue('PASSWORD_RESET_URL')
    const raw =
      explicit ?? envValue('PASSWORD_RESET_BASE_URL', 'WEB_APP_URL', 'WEB_ORIGIN', 'APP_ORIGIN')
    if (!raw && process.env.NODE_ENV === 'production')
      throw Error('Missing password reset destination')
    const url = new URL(raw ?? 'http://localhost:3000')
    if (
      url.username ||
      url.password ||
      (url.protocol !== 'https:' &&
        !(
          url.protocol === 'http:' &&
          process.env.NODE_ENV !== 'production' &&
          ['127.0.0.1', 'localhost'].includes(url.hostname)
        ))
    )
      throw Error('Invalid password reset destination')
    if (!explicit) {
      const basePath = url.pathname.replace(/\/+$/, '')
      url.pathname = (basePath.endsWith('/app') ? basePath : basePath + '/app') + '/reset-password'
      url.search = ''
    }
    url.hash = ''
    url.searchParams.set('token', token)
    return url.toString()
  }

  private async deliverEmailOtp(email: string, code: string, locale?: string) {
    await this.deliverAuthEmail({
      email,
      content: emailOtpContent(code, locale),
      webhookPayload: { type: 'email_login', to: email, code, locale },
      failureMessage: 'Failed to send verification email',
    })
  }

  private async deliverPasswordResetEmail(email: string, resetUrl: string, locale?: string) {
    await this.deliverAuthEmail({
      email,
      content: passwordResetContent(resetUrl, locale),
      webhookPayload: { type: 'password_reset', to: email, resetUrl, locale },
      failureMessage: 'Failed to send password reset email',
    })
  }

  private async deliverAuthEmail(input: {
    email: string
    content: { subject: string; text: string; html: string }
    webhookPayload: Record<string, unknown>
    failureMessage: string
  }) {
    const webhookUrl = process.env.EMAIL_OTP_WEBHOOK_URL
    if (webhookUrl) {
      const res = await this.deps.safeHttpClient.fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input.webhookPayload),
      })
      if (!res.ok) {
        throw Object.assign(new Error(input.failureMessage), {
          status: 502,
          code: 'EMAIL_SEND_FAILED',
        })
      }
      return
    }

    await sendMail(input.email, input.content)
  }
}
