import { registerRentalClaims } from '../rental-claims'
import { registerAdminAccounts } from '../accounts'
import { registerAdminDeliveries } from '../deliveries'
import { registerAdminSubscriptions } from '../subscriptions'
import { operatorOnly } from '../../identity/authorization'
import { Hono } from 'hono'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { registerAdminWallet } from '../wallet'
import { registerAdminStatistics } from '../statistics'
import { registerAdminInvites } from '../invites'
import { registerAdminUsers } from '../users'
import { registerAdminServers } from '../servers'
import { registerAdminApplications } from '../applications'
import { registerAdminCatalog } from '../catalog'
import { registerAdminModeration } from '../moderation'
import { registerAdminBots } from '../bots'
import { registerAdminPasswordAudit } from '../password-audit'
export function createAdminHandler(container: AppContainer) {
  const adminHandler = new Hono()

  adminHandler.use('*', authMiddleware)

  adminHandler.use('*', operatorOnly(container))
  adminHandler.get('/wallet/receipts', async (c) =>
    c.json({ items: await container.resolve('receiptsService').summary() }),
  )
  registerRentalClaims(adminHandler, container)
  registerAdminAccounts(adminHandler, container)
  registerAdminDeliveries(adminHandler, container)
  registerAdminWallet(adminHandler, container)
  registerAdminStatistics(adminHandler, container)
  registerAdminInvites(adminHandler, container)
  registerAdminUsers(adminHandler, container)
  registerAdminServers(adminHandler, container)
  registerAdminApplications(adminHandler, container)
  registerAdminCatalog(adminHandler, container)
  registerAdminModeration(adminHandler, container)
  registerAdminBots(adminHandler, container)
  registerAdminPasswordAudit(adminHandler, container)
  registerAdminSubscriptions(adminHandler, container)
  return adminHandler
}
