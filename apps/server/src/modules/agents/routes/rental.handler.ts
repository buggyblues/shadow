import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { apiError } from '../../../lib/api-error'
import { commandKey, pageQuery } from '../../../lib/economy-input'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { sessionActor } from '../../../security/actor'
import {
  contractView,
  ownedListing,
  page,
  participant,
  reportView,
  usageView,
} from '../rental-views'
import { offerSummary } from '../services/rental-pricing'
import {
  browseListingsSchema,
  contractPageQuery,
  createListingSchema,
  updateListingSchema,
  recordUsageSchema,
  reportViolationSchema,
  terminateContractSchema,
  signContractSchema,
  rentalQuoteQuery,
} from '../validation/rental.schema'

export function createRentalHandler(container: AppContainer) {
  const app = new Hono()
  app.get('/listings', zValidator('query', browseListingsSchema), async (c) => {
    const query = c.req.valid('query')
    const rows = await container.resolve('agentListingDao').browse({
      ...query,
      limit: query.limit + 1,
      excludeOwner: c.get('platformAccount')?.userId,
    })
    return c.json(page(rows.map(offerSummary), query))
  })
  app.get('/listings/:listingId', async (c) =>
    c.json(
      offerSummary(
        await container.resolve('rentalService').getListingDetail(c.req.param('listingId')),
      ),
    ),
  )
  app.use('*', authMiddleware)

  app.get('/my-listings', zValidator('query', pageQuery), async (c) => {
    const query = c.req.valid('query')
    const rows = await container
      .resolve('agentListingDao')
      .findByOwnerId(sessionActor(c.get('actor')).userId, { ...query, limit: query.limit + 1 })
    return c.json(page(rows.map(ownedListing), query))
  })
  app.post('/listings', zValidator('json', createListingSchema), async (c) => {
    const listing = await container
      .resolve('rentalService')
      .createListing(sessionActor(c.get('actor')).userId, c.req.valid('json'))
    return c.json(ownedListing(listing), 201)
  })
  app.put('/listings/:listingId', zValidator('json', updateListingSchema), async (c) => {
    const listing = await container
      .resolve('rentalService')
      .updateListing(
        c.req.param('listingId'),
        sessionActor(c.get('actor')).userId,
        c.req.valid('json'),
      )
    return c.json(ownedListing(listing))
  })
  app.delete('/listings/:listingId', async (c) => {
    await container
      .resolve('rentalService')
      .deleteListing(c.req.param('listingId'), sessionActor(c.get('actor')).userId)
    return c.json({ ok: true })
  })
  app.get('/listings/:listingId/quote', zValidator('query', rentalQuoteQuery), async (c) =>
    c.json(
      await container
        .resolve('rentalService')
        .quote(
          sessionActor(c.get('actor')).userId,
          c.req.param('listingId'),
          c.req.valid('query').durationHours,
        ),
    ),
  )
  app.post('/contracts', zValidator('json', signContractSchema), async (c) => {
    const row = await container
      .resolve('rentalService')
      .signContract(sessionActor(c.get('actor')).userId, c.req.valid('json'))
    return c.json(contractView(row), 201)
  })
  app.get('/contracts', zValidator('query', contractPageQuery), async (c) => {
    const query = c.req.valid('query')
    const rows = await container
      .resolve('rentalService')
      .getMyContracts(sessionActor(c.get('actor')).userId, { ...query, limit: query.limit + 1 })
    return c.json(page(rows.map(contractView), query))
  })
  app.get('/contracts/:contractId', async (c) => {
    const row = await participant(
      container,
      c.req.param('contractId'),
      sessionActor(c.get('actor')).userId,
    )
    const reports = await container.resolve('rentalViolationDao').findByContractId(row.id)
    return c.json({ contract: contractView(row), reports: reports.map(reportView) })
  })
  app.get('/contracts/:contractId/usage', zValidator('query', pageQuery), async (c) => {
    const query = c.req.valid('query')
    const row = await participant(
      container,
      c.req.param('contractId'),
      sessionActor(c.get('actor')).userId,
    )
    const items = await container
      .resolve('rentalUsageDao')
      .findByContractId(row.id, { ...query, limit: query.limit + 1 })
    return c.json(
      page(
        items.map((item) => usageView(item, row)),
        query,
      ),
    )
  })
  app.post(
    '/contracts/:contractId/usage/:usageId/review',
    zValidator(
      'json',
      z
        .object({
          idempotencyKey: commandKey,
          expectedAmount: z.number().int().min(0).max(2147483647),
          decision: z.enum(['approved', 'declined']),
        })
        .strict(),
    ),
    async (c) => {
      const actor = c.get('actor')
      const row = await participant(
        container,
        c.req.param('contractId'),
        sessionActor(actor).userId,
      )
      const reviewed = await container
        .resolve('rentalService')
        .reviewUsage(row.id, c.req.param('usageId').toLowerCase(), actor, c.req.valid('json'))
      return c.json(usageView(reviewed, row))
    },
  )
  app.post(
    '/contracts/:contractId/report',
    zValidator('json', reportViolationSchema.strict()),
    async (c) => {
      const actor = sessionActor(c.get('actor'))
      const row = await participant(container, c.req.param('contractId'), actor.userId)
      const report = await container
        .resolve('rentalService')
        .reportViolation(row.id, actor.userId, c.req.valid('json'))
      return c.json(reportView(report), 201)
    },
  )
  app.post(
    '/contracts/:contractId/terminate',
    zValidator('json', terminateContractSchema.strict()),
    async (c) => {
      const actor = sessionActor(c.get('actor'))
      const row = await participant(container, c.req.param('contractId'), actor.userId)
      const { reason, idempotencyKey } = c.req.valid('json')
      const ended = await container
        .resolve('rentalService')
        .terminateContract(row.id, actor.userId, reason, idempotencyKey)
      if (!ended) throw apiError('RENTAL_CONTRACT_NOT_FOUND', 404)
      return c.json(contractView(ended))
    },
  )

  app.post('/contracts/:contractId/usage', zValidator('json', recordUsageSchema), async (c) => {
    const actor = c.get('actor')
    if (actor.kind !== 'bot') {
      return c.json({ ok: false, error: 'Usage can only be recorded by the bound Bot' }, 403)
    }
    const rentalService = container.resolve('rentalService')
    const usage = await rentalService.recordUsage(
      c.req.param('contractId'),
      c.req.valid('json'),
      actor,
    )
    return c.json({ ...usage, success: true }, 201)
  })

  return app
}
