import {
  type AwilixContainer,
  type InferCradleFromResolvers,
  createContainer,
  InjectionMode,
  asValue,
} from 'awilix'
import type { Server as SocketIOServer } from 'socket.io'
import type { Database } from '../db'
import { logger } from '../infrastructure/logger'
import { identityServices } from '../modules/identity/services'
import { integrationsServices } from '../modules/integrations/services'
import { communityServices } from '../modules/community/services'
import { messagingServices } from '../modules/messaging/services'
import { socialServices } from '../modules/social/services'
import { membershipServices } from '../modules/membership/services'
import { storageServices } from '../modules/storage/services'
import { commerceServices } from '../modules/commerce/services'
import { billingServices } from '../modules/billing/services'
import { agentsServices } from '../modules/agents/services'
import { computeServices } from '../modules/compute/services'
import { applicationsServices } from '../modules/applications/services'
import { adminServices } from '../modules/admin/services'

// Never retain singleton instances across containers. A test or an isolated
// site may have a different database, event transport or request context.
function registrations(db: Database, io: SocketIOServer) {
  return {
    db: asValue(db),
    logger: asValue(logger),
    io: asValue(io),
    ...identityServices(),
    ...integrationsServices(),
    ...communityServices(),
    ...messagingServices(),
    ...socialServices(),
    ...membershipServices(),
    ...storageServices(),
    ...commerceServices(),
    ...billingServices(),
    ...agentsServices(),
    ...computeServices(),
    ...applicationsServices(),
    ...adminServices(),
  }
}

export type Cradle = InferCradleFromResolvers<ReturnType<typeof registrations>>
export type AppContainer = AwilixContainer<Cradle>
export function createAppContainer(db: Database, io?: SocketIOServer): AppContainer {
  const container = createContainer<Cradle>({ injectionMode: InjectionMode.PROXY, strict: true })
  const silentTransport = {
    to: () => ({ emit: () => undefined, disconnectSockets: () => undefined }),
  } as unknown as SocketIOServer
  container.register(registrations(db, io ?? silentTransport))
  return container
}
