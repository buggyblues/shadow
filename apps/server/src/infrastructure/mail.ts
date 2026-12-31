import nodemailer from 'nodemailer'
import { Resend } from 'resend'
import { apiError } from '../lib/api-error'

export function envValue(...keys: string[]) {
  for (const key of keys) {
    const value = process.env[key]?.trim()
    if (value) return value
  }
}

function configuration() {
  const apiKey = envValue('RESEND_API_KEY', 'EMAIL_RESEND_API_KEY')
  const resendFrom = envValue('RESEND_FROM', 'EMAIL_RESEND_FROM')
  if (apiKey && resendFrom) return { kind: 'resend' as const, apiKey, from: resendFrom }
  const host = envValue('EMAIL_SMTP_HOST', 'SMTP_HOST')
  const from = envValue('EMAIL_SMTP_FROM', 'SMTP_FROM', 'MAIL_FROM')
  if (!host || !from) return
  const port = Number(envValue('EMAIL_SMTP_PORT', 'SMTP_PORT') ?? 587)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return
  const user = envValue('EMAIL_SMTP_USER', 'SMTP_USER')
  const pass = envValue('EMAIL_SMTP_PASSWORD', 'SMTP_PASSWORD')
  if (!!user !== !!pass) return
  const setting = envValue('EMAIL_SMTP_SECURE', 'SMTP_SECURE')
  const secure = setting ? ['1', 'true', 'yes', 'on'].includes(setting.toLowerCase()) : port === 465
  return {
    kind: 'smtp' as const,
    host,
    port,
    secure,
    auth: user && pass ? { user, pass } : undefined,
    from,
  }
}

export function mailAvailable() {
  return !!configuration()
}

export type MailContent = { subject: string; text: string; html?: string }

export async function sendMail(to: string, content: MailContent, id?: string) {
  const config = configuration()
  if (!config) throw apiError('EMAIL_DELIVERY_NOT_CONFIGURED', 503)
  const message = { from: config.from, to, ...content }
  try {
    if (config.kind === 'resend') {
      const client = new Resend(config.apiKey)
      const result = id
        ? await client.emails.send(message, { idempotencyKey: id })
        : await client.emails.send(message)
      if (result.error) throw result.error
      return
    }
    const { host, port, secure, auth } = config
    const smtp = nodemailer.createTransport({
      host,
      port,
      secure,
      auth,
      requireTLS: !secure && !['localhost', '127.0.0.1', '::1'].includes(host),
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
      disableFileAccess: true,
      disableUrlAccess: true,
    })
    await smtp.sendMail({
      ...message,
      ...(id ? { messageId: '<' + id + '@receipts.shadow.local>' } : {}),
    })
  } catch {
    // Provider exceptions can carry message contents, addresses and authentication details.
    throw apiError('EMAIL_SEND_FAILED', 502)
  }
}
