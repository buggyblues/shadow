import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { lookup } from 'mime-types'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { buildContentDispositionHeader } from '../../storage/services/media.service'

export function createPaidFileHandler(container: AppContainer) {
  const h = new Hono()

  h.get('/paid-files/:fileId', authMiddleware, async (c) => {
    const user = c.get('user')
    const fileId = c.req.param('fileId')
    if (!fileId) return c.json({ ok: false, error: 'PAID_FILE_NOT_FOUND' }, 404)
    const paidFileService = container.resolve('paidFileService')
    return c.json(await paidFileService.getFileState(user.userId, fileId))
  })

  h.post('/paid-files/:fileId/open', authMiddleware, async (c) => {
    const fileId = c.req.param('fileId')
    if (!fileId) return c.json({ ok: false, error: 'PAID_FILE_NOT_FOUND' }, 404)
    const paidFileService = container.resolve('paidFileService')
    const opened = await paidFileService.openPaidFile(c.get('actor'), fileId)
    setCookie(c, paidFileGrantCookie(opened.grant.id), opened.grantToken, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: c.req.url.startsWith('https://'),
      path: `/api/paid-files/${fileId}/view/${opened.grant.id}`,
      maxAge: Math.max(
        1,
        Math.floor((new Date(opened.grant.expiresAt).getTime() - Date.now()) / 1000),
      ),
    })
    return c.json(opened, 201)
  })

  h.get('/paid-files/:fileId/view/:grantId', async (c) => {
    const paidFileService = container.resolve('paidFileService')
    const fileId = c.req.param('fileId')
    const grantId = c.req.param('grantId')
    if (!fileId || !grantId) return c.json({ ok: false, error: 'PAID_FILE_GRANT_NOT_FOUND' }, 404)
    const result = await paidFileService.readGrantFile({
      fileId,
      grantId,
      token:
        c.req.header('x-paid-file-grant-token') ??
        getCookie(c, paidFileGrantCookie(grantId)) ??
        c.req.query('token'),
    })
    const contentType = result.file.mime || lookup(result.file.name) || 'application/octet-stream'
    const headers: Record<string, string> = {
      'Cache-Control': 'private, no-store',
      'Content-Disposition': buildContentDispositionHeader('inline', result.file.name),
      'Content-Type': String(contentType),
      'X-Content-Type-Options': 'nosniff',
    }
    if (/html/i.test(String(contentType))) {
      headers['Content-Security-Policy'] = [
        'sandbox allow-scripts',
        "default-src 'none'",
        "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com",
        "style-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com",
        'img-src data: blob: https:',
        'media-src data: blob: https:',
        'font-src data: https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com',
        "connect-src 'none'",
        "frame-ancestors 'self'",
      ].join('; ')
    }
    return c.body(new Uint8Array(result.buffer), 200, headers)
  })

  return h
}

function paidFileGrantCookie(grantId: string) {
  return `shadow_paid_file_grant_${grantId.replaceAll('-', '_')}`
}
