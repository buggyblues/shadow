import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { pageQuery } from '../../lib/economy-input'

const history = pageQuery.extend({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  audience: z.enum(['ledger', 'consumer']).default('ledger'),
  direction: z.enum(['all', 'income', 'expense']).default('all'),
})

export function registerShopWallet(h: Hono, container: AppContainer) {
  h.get('/wallet', async (c) =>
    c.json(await container.resolve('walletService').getWallet(c.get('user').userId)),
  )
  h.get('/wallet/transactions', zValidator('query', history), async (c) => {
    const { limit, offset, ...filters } = c.req.valid('query')
    return c.json(
      await container
        .resolve('walletService')
        .getTransactions(c.get('user').userId, limit, offset, filters),
    )
  })
}
