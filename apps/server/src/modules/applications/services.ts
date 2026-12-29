import { asClass } from 'awilix'
import { SpaceAppDao } from './data/space-app.dao'
import { SpaceAppAuthority } from './services/space-app-authority'
import { SpaceAppService } from './services/space-app.service'
import { SpaceAppEventBus } from './services/space-app-event-bus'

export function applicationsServices() {
  return {
    spaceAppDao: asClass(SpaceAppDao).singleton(),
    spaceAppAuthority: asClass(SpaceAppAuthority).singleton(),
    spaceAppService: asClass(SpaceAppService).singleton(),
    spaceAppEventBus: asClass(SpaceAppEventBus).singleton(),
  }
}
