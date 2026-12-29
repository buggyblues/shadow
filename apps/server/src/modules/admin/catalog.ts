import { zValidator } from '@hono/zod-validator'
import { type Context } from 'hono'
import type { AppContainer } from '../../bootstrap/services'
import { createSpaceAppCatalogEntrySchema } from '../applications/validation/space-app.schema'
import { adminPage, adminPagination } from './shared'
import type { Hono } from 'hono'

export function registerAdminCatalog(adminHandler: Hono, container: AppContainer) {
  const listSpaceAppCatalog = async (c: Context) => {
    const spaceAppService = container.resolve('spaceAppService')
    const locale = c.req.query('locale') ?? c.req.header('accept-language')?.split(',')[0]
    const { limit, offset } = adminPagination(c, 100)
    const search = c.req.query('search')?.trim().toLowerCase()
    const entries = await spaceAppService.listAdminCatalog({ locale })
    const filtered = search
      ? entries.filter((entry) =>
          [
            entry.name,
            entry.appKey,
            entry.description ?? '',
            entry.tagline ?? '',
            entry.summary ?? '',
            ...(entry.categories ?? []),
            ...(entry.supportedLanguages ?? []),
          ]
            .join(' ')
            .toLowerCase()
            .includes(search),
        )
      : entries
    const pagedEntries = filtered.slice(offset, offset + limit)

    return c.json(adminPage(pagedEntries, filtered.length, limit, offset))
  }

  adminHandler.get('/space-app-catalog', listSpaceAppCatalog)

  const upsertSpaceAppCatalogEntry = async (c: any) => {
    const spaceAppService = container.resolve('spaceAppService')
    const entry = await spaceAppService.upsertCatalogEntry(c.get('actor'), c.req.valid('json'))
    return c.json(entry, 201)
  }

  adminHandler.post(
    '/space-app-catalog',
    zValidator('json', createSpaceAppCatalogEntrySchema),
    upsertSpaceAppCatalogEntry,
  )

  const deleteSpaceAppCatalogEntry = async (c: Context) => {
    const spaceAppService = container.resolve('spaceAppService')
    const result = await spaceAppService.deleteCatalogEntry(c.req.param('id')!)
    return c.json(result)
  }

  adminHandler.delete('/space-app-catalog/:id', deleteSpaceAppCatalogEntry)

  // Actor: user admin
  // Resource: space_app_catalog
  // Action: manage
  // Data class: public marketplace metadata refreshed from Space App manifest
  const refreshSpaceAppCatalogEntry = async (c: Context) => {
    const spaceAppService = container.resolve('spaceAppService')
    const entry = await spaceAppService.refreshCatalogEntryForAdmin(c.req.param('id')!)
    return c.json(entry)
  }

  adminHandler.post('/space-app-catalog/:id/refresh', refreshSpaceAppCatalogEntry)
}
