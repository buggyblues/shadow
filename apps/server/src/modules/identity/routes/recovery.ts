import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AppContainer } from '../../../bootstrap/services'
import { createRateLimitMiddleware } from '../../../middleware/rate-limit.middleware'
import { passwordResetStartSchema, passwordResetCompleteSchema } from '../validation/auth.schema'

export function createRecoveryHandler(container: AppContainer, accountOnly = false) {
  const h = new Hono()
  const startLimit = createRateLimitMiddleware({
    namespace: 'auth-password-reset',
    windowMs: 600000,
    limit: 5,
  })
  const completeLimit = createRateLimitMiddleware({
    namespace: 'auth-password-complete',
    windowMs: 60000,
    limit: 12,
  })
  h.use('/password-reset/*', bodyLimit({ maxSize: 32768 }), async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    if (accountOnly && c.req.header('authorization') !== undefined)
      return c.json({ code: 'AUTHENTICATION_REQUIRED' }, 401)
    if (c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json')
      return c.json({ code: 'INVALID_CONTENT_TYPE' }, 415)
    await next()
  })
  h.post(
    '/password-reset/start',
    startLimit,
    zValidator('json', passwordResetStartSchema),
    async (c) => {
      return c.json(await container.resolve('authService').startPasswordReset(c.req.valid('json')))
    },
  )
  h.post(
    '/password-reset/complete',
    completeLimit,
    zValidator('json', passwordResetCompleteSchema),
    async (c) => {
      const userAgent = c.req.header('user-agent')
      const ipAddress =
        c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? c.req.header('x-real-ip')
      try {
        await container
          .resolve('authService')
          .completePasswordReset(c.req.valid('json'), { ipAddress, userAgent })
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code === 'PASSWORD_RESET_TOKEN_INVALID' || code === 'PASSWORD_TOO_LONG')
          return c.json({ ok: false, code, error: code }, 400)
        throw error
      }
      return c.json({ ok: true })
    },
  )
  return h
}
