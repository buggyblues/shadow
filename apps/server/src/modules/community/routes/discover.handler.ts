import { zValidator } from '@hono/zod-validator'
import { type Context, Hono } from 'hono'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { directory, directoryQuery } from '../services/discovery-directory'
import { businessDirectory } from '../services/business-directory'
import {
  marketplaceProducts,
  marketplaceCategories,
  productQuery,
  categoryQuery,
  shopQuery,
} from '../../commerce/marketplace'

export function createDiscoverHandler(container: AppContainer) {
  const handler = new Hono()
  handler.get('/feed', zValidator('query', directoryQuery), async (c) =>
    c.json(await directory(container, c.req.valid('query'))),
  )
  handler.get('/search', zValidator('query', directoryQuery), async (c) =>
    c.json(await directory(container, c.req.valid('query'), true)),
  )
  handler.get('/business', authMiddleware, zValidator('query', shopQuery), async (c) =>
    c.json(await businessDirectory(container, c.req.valid('query'))),
  )
  handler.get(
    '/marketplace/products',
    authMiddleware,
    zValidator('query', productQuery),
    async (c) => c.json(await marketplaceProducts(container, c.req.valid('query'))),
  )
  handler.get(
    '/marketplace/categories',
    authMiddleware,
    zValidator('query', categoryQuery),
    async (c) => c.json(await marketplaceCategories(container, c.req.valid('query'))),
  )
  const listSpaceApps = async (c: Context) => {
    const spaceAppService = container.resolve('spaceAppService')
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? '48'), 1), 96)
    const offset = Math.max(Number(c.req.query('offset') ?? '0'), 0)
    const q = c.req.query('q')?.trim() ?? ''
    const locale = c.req.query('locale') ?? c.req.header('accept-language')?.split(',')[0]
    const result = await spaceAppService.listDiscoverCatalog({ q, limit, offset, locale })
    return c.json(result)
  }

  const getSpaceApp = async (c: Context) => {
    const spaceAppService = container.resolve('spaceAppService')
    const appKey = c.req.param('appKey')
    if (!appKey) {
      return c.json({ error: 'appKey is required' }, 400)
    }
    const locale = c.req.query('locale') ?? c.req.header('accept-language')?.split(',')[0]
    const app = await spaceAppService.getDiscoverCatalogEntry(appKey, { locale })
    return c.json(app)
  }

  /**
   * GET /api/discover/space-apps
   * Official Space App directory.
   * Security: actor=user via authMiddleware; resource=space_app_catalog; action=read;
   * data class=public/login-required marketplace metadata.
   */
  handler.get('/space-apps', authMiddleware, listSpaceApps)

  /**
   * GET /api/discover/space-apps/:appKey
   * Official Space App directory detail.
   * Security: actor=user via authMiddleware; resource=space_app_catalog; action=read;
   * data class=public/login-required marketplace metadata.
   */
  handler.get('/space-apps/:appKey', authMiddleware, getSpaceApp)

  return handler
}
