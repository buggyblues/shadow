import { asClass } from 'awilix'
import { MediaAccessGateway } from './access/media-access.gateway'
import { WorkspaceDao } from './data/workspace.dao'
import { WorkspaceNodeDao } from './data/workspace-node.dao'
import { MediaService } from './services/media.service'
import { WorkspaceService } from './services/workspace.service'

export function storageServices() {
  return {
    mediaAccessGateway: asClass(MediaAccessGateway).singleton(),
    workspaceDao: asClass(WorkspaceDao).singleton(),
    workspaceNodeDao: asClass(WorkspaceNodeDao).singleton(),
    mediaService: asClass(MediaService).singleton(),
    workspaceService: asClass(WorkspaceService).singleton(),
  }
}
