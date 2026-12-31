import type { Context, Next } from 'hono'

/**
 * Security HTTP headers middleware.
 *
 * Sets headers recommended by OWASP:
 * - X-Content-Type-Options: nosniff
 * - X-Frame-Options: DENY
 * - X-XSS-Protection: 0 (modern browsers ignore this; disables legacy filter)
 * - Referrer-Policy: strict-origin-when-cross-origin
 * - Strict-Transport-Security: production only
 */
export async function securityHeadersMiddleware(c: Context, next: Next): Promise<void> {
  await next()

  const isPaidFileGrantView = /^\/api\/paid-files\/[^/]+\/view\/[^/]+$/.test(c.req.path)
  c.header('X-Content-Type-Options', 'nosniff')
  const embeddedApp =
    /^\/api\/v1\/hosted-apps\/[a-f0-9-]{36}\/play$/i.test(c.req.path) &&
    c.res.headers.get('X-Frame-Options') === 'SAMEORIGIN'
  if (!isPaidFileGrantView && !embeddedApp) {
    c.header('X-Frame-Options', 'DENY')
  }
  c.header('X-XSS-Protection', '0')
  c.header('Referrer-Policy', embeddedApp ? 'no-referrer' : 'strict-origin-when-cross-origin')

  // HSTS only in production
  if (process.env.NODE_ENV === 'production') {
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
}
