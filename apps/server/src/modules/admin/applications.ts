import { and, desc, eq, ilike, inArray, or, type SQL, sql } from 'drizzle-orm'
import type { AppContainer } from '../../bootstrap/services'
import { servers as serversTable, spaceAppBotGrants, spaceAppInstallations } from '../../db/schema'
import { adminPage, adminPagination } from './shared'
import type { Hono } from 'hono'

export function registerAdminApplications(adminHandler: Hono, container: AppContainer) {
  // ── Space Apps ────────────────────────
  // Actor: user admin
  // Resource: space_app_installation
  // Action: read/manage
  // Data class: server-private
  adminHandler.get('/space-apps', async (c) => {
    const db = container.resolve('db')
    const { limit, offset } = adminPagination(c, 100)
    const search = c.req.query('search')?.trim()
    const conditions: SQL[] = []

    if (search) {
      const pattern = `%${search}%`
      const searchCondition = or(
        ilike(spaceAppInstallations.name, pattern),
        ilike(spaceAppInstallations.appKey, pattern),
        ilike(spaceAppInstallations.apiBaseUrl, pattern),
        ilike(spaceAppInstallations.description, pattern),
        ilike(serversTable.name, pattern),
        ilike(serversTable.slug, pattern),
      )
      if (searchCondition) conditions.push(searchCondition)
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined

    const rowsPromise = whereClause
      ? db
          .select({
            app: spaceAppInstallations,
            server: {
              id: serversTable.id,
              name: serversTable.name,
              slug: serversTable.slug,
            },
          })
          .from(spaceAppInstallations)
          .innerJoin(serversTable, eq(spaceAppInstallations.serverId, serversTable.id))
          .where(whereClause)
          .orderBy(desc(spaceAppInstallations.updatedAt), desc(spaceAppInstallations.id))
          .limit(limit)
          .offset(offset)
      : db
          .select({
            app: spaceAppInstallations,
            server: {
              id: serversTable.id,
              name: serversTable.name,
              slug: serversTable.slug,
            },
          })
          .from(spaceAppInstallations)
          .innerJoin(serversTable, eq(spaceAppInstallations.serverId, serversTable.id))
          .orderBy(desc(spaceAppInstallations.updatedAt), desc(spaceAppInstallations.id))
          .limit(limit)
          .offset(offset)

    const countPromise = whereClause
      ? db
          .select({ count: sql<number>`count(*)::int` })
          .from(spaceAppInstallations)
          .innerJoin(serversTable, eq(spaceAppInstallations.serverId, serversTable.id))
          .where(whereClause)
      : db.select({ count: sql<number>`count(*)::int` }).from(spaceAppInstallations)

    const [rows, countResult] = await Promise.all([rowsPromise, countPromise])

    const appIds = rows.map((row) => row.app.id)
    const grantCounts =
      appIds.length > 0
        ? await db
            .select({
              spaceAppId: spaceAppBotGrants.spaceAppId,
              count: sql<number>`count(*)::int`,
            })
            .from(spaceAppBotGrants)
            .where(inArray(spaceAppBotGrants.spaceAppId, appIds))
            .groupBy(spaceAppBotGrants.spaceAppId)
        : []
    const grantCountMap = new Map(grantCounts.map((row) => [row.spaceAppId, Number(row.count)]))
    const catalogEntries = await container.resolve('spaceAppService').listAdminCatalog()
    const catalogByAppKey = new Map(catalogEntries.map((entry) => [entry.appKey, entry]))

    const responseApps = rows.map((row) => {
      const catalogEntry = catalogByAppKey.get(row.app.appKey)
      const marketplace = row.app.manifest.marketplace
      return {
        id: row.app.id,
        serverId: row.app.serverId,
        serverName: row.server.name,
        serverSlug: row.server.slug,
        appKey: row.app.appKey,
        name: row.app.name,
        description: row.app.description,
        iconUrl: row.app.iconUrl,
        manifestUrl: row.app.manifestUrl,
        manifest: row.app.manifest,
        iframeEntry: row.app.iframeEntry,
        apiBaseUrl: row.app.apiBaseUrl,
        status: row.app.status,
        commandCount: row.app.manifest.commands.length,
        skillCount: row.app.manifest.skills?.length ?? 0,
        grantCount: grantCountMap.get(row.app.id) ?? 0,
        inCatalog: Boolean(catalogEntry),
        catalogEntryId: catalogEntry?.id ?? null,
        catalogStatus: catalogEntry?.status ?? null,
        categories: marketplace?.categories ?? [],
        supportedLanguages: marketplace?.supportedLanguages ?? [],
        coverImageUrl:
          marketplace?.coverImageUrl ?? marketplace?.gallery?.[0]?.url ?? row.app.iconUrl,
        createdAt: row.app.createdAt,
        updatedAt: row.app.updatedAt,
      }
    })

    return c.json(adminPage(responseApps, Number(countResult[0]?.count ?? 0), limit, offset))
  })

  adminHandler.delete('/space-apps/:id', async (c) => {
    const spaceAppDao = container.resolve('spaceAppDao')
    await spaceAppDao.deleteById(c.req.param('id'))
    return c.json({ ok: true })
  })

  // Actor: user admin
  // Resource: space_app_installation
  // Action: manage
  // Data class: server-private manifest metadata
  adminHandler.post('/space-apps/:id/refresh', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const app = await spaceAppService.refreshInstalledSpaceAppForAdmin(c.req.param('id'))
    return c.json(app)
  })

  // Actor: user admin
  // Resource: space_app_catalog
  // Action: manage
  // Data class: server-private manifest promoted to public marketplace metadata
  adminHandler.post('/space-apps/:id/catalog', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const sourceSpaceAppId = c.req.param('id')
    if (!sourceSpaceAppId) {
      return c.json({ error: 'Space App id is required' }, 400)
    }
    const entry = await spaceAppService.upsertCatalogEntry(c.get('actor'), {
      sourceSpaceAppId,
      status: 'active',
    })
    return c.json(entry, 201)
  })
}
